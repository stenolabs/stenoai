"""Keep the live transcript in the language the user picked.

Parakeet TDT v3 takes no language: it guesses one from the audio, for every
utterance anew. On the short, noisy utterances of a live call the guess is
sometimes wrong, and a German speaker reads English or French that nobody said.

When the user picked a language, ``transcribe_in_language`` checks each text the
model returns. If it is clearly in another language and the model was unsure of
it, the utterance is decoded once more with a few seconds of clean speech in the
picked language in front, which gives the model the context to guess right.
Everything else is passed on untouched. That includes text in another language
that the model was sure of: most likely someone really is speaking it.

If the second decode finds no words, the utterance is unclear, and the live
transcript says so instead of showing a sentence nobody said. The transcript made
after the recording does not go through here.
"""

import logging
import re
import time
import wave
from typing import Callable, Optional

from src.silero_vad import _resolve_model_path

logger = logging.getLogger(__name__)

# Frequent short words of conversation. Words that several languages share
# ("was", "die", "in") belong in every list they fit, so they cancel out. "Okay"
# is in none: it is said in all of them.
# src/language_detect.py is no use here: it judges a whole transcript and needs
# far more words than one utterance has.
_WORDS = {
    language: frozenset(words.split())
    for language, words in {
        "en": """
            the a an and or but if so of to in on at by for from with about into
            i you he she it we they me him her us them my your his its our their
            this that these those there here what when where who why how which
            is are was were be been am do does did don have has had can could
            will would should shall may might must not no yes yeah hey
            hello hi well just right like know think want get got go going see
            say said then than now out up as all some any more very thanks thank
            please s t ll re ve m d let because one good really were way also over
            even man come per
        """,
        "de": """
            der die das den dem des ein eine einen einem einer eines und oder aber
            wenn dann weil dass ob als wie was wer wo warum wann ich du er sie es
            wir ihr mich mir dich dir ihn ihm ihnen uns euch mein meine meinen
            meiner meinem dein deine sein seine ihre unser unsere ist sind war
            waren bin bist wird werden wurde würde hab habe hast hat haben hatte
            kann kannst können könnte könnten muss müssen soll sollte will willst
            wollen wollte möchte darf mag nicht kein keine nein ja jo nee doch
            noch schon mal so also auch nur sehr mehr viel hier da dort jetzt
            heute morgen immer nie auf an am in im ins aus bei mit nach von vom
            vor zu zum zur für über unter um durch ohne gegen bis seit man alles
            etwas nichts genau gut hallo bitte danke guten tag halt eben
            denn gerade geht gibt gemacht gesagt sag mach weiß glaube äh ähm
            na ne je sei alle klar sicher passt termin
        """,
        "fr": """
            le la les l un une des du de d au aux et ou mais si que qu qui quoi
            dont où quand comment pourquoi je j tu il elle on nous vous ils elles
            me m te t se s lui leur y en ce c ça cela cet cette ces mon ma mes ton
            ta tes son sa ses notre nos votre vos est es suis sont sommes êtes
            était été être ai as a avons avez ont avait avoir fait faire va vais
            vont peut peux dois doit faut veux veut voudrais ne n pas plus rien
            non oui ouais bien très trop aussi alors donc puis comme dans sur sous
            avec sans pour par chez ici là bonjour merci salut voilà tout tous
            à entre dit eu mal mis accord sais sait
        """,
        "it": """
            il lo la i gli le l un uno una di del della dello dei delle degli a al
            alla allo ai alle da dal dalla in nel nella con su sul sulla per tra
            fra e ed o ma se che chi cosa come quando dove perché io tu lui lei
            noi voi loro mi ti ci vi si ne mio mia tuo tua suo sua nostro è sono
            sei siamo siete era ero ho hai ha abbiamo avete hanno avere essere
            fare fatto posso può vorrei voglio devo deve non no sì più molto anche
            ancora già poi allora quindi però questo questa quello quella qui
            bene buongiorno ciao grazie ecco tutto niente
            d c s me te va so sa ce ben accordo
        """,
        "es": """
            el la los las lo un una unos unas de del a al en con por para sin
            sobre entre y e o u pero si que qué quien quién como cómo cuando
            cuándo donde dónde porque yo tú él ella nosotros ellos ellas usted
            ustedes me te se le les nos mi mis tu tus su sus es son soy eres
            somos era fue ser está están estoy estar estaba he has ha hemos han
            hay tengo tiene tener hacer hago puedo puede quiero quiere quisiera
            no sí más muy también ya entonces pues bueno bien este esta esto ese
            esa eso aquí ahí hola gracias buenas buenos todo nada
            dos uno va da mal cosa van ti
        """,
        "nl": """
            de het een en of maar als dan dat die dit deze wat wie waar wanneer
            waarom hoe ik je jij u hij zij ze we wij jullie mij me jou hem haar
            ons mijn jouw zijn is ben bent was waren heb hebt heeft hebben had
            word wordt worden kan kun kunt kunnen kon moet moeten zal zullen zou
            wil willen mag ga gaat gaan doe doet niet geen nee ja nog al ook wel
            zo heel erg veel meer hier daar er nu toch even in op aan van voor
            naar met bij uit over om te door tot goed goedendag hallo dank graag
            omdat iets niets alles na alle man werden want per ter
            haag t s n
        """,
        "pt": """
            o a os as um uma uns umas de do da dos das em no na nos nas ao aos à
            por pelo pela para pra com sem sobre e ou mas se que quem como quando
            onde porque eu tu ele ela nós vocês você eles elas me te lhe meu
            minha teu tua seu sua nosso isso isto este esta esse essa aquele é
            são sou somos era foi ser está estão estou estar tenho tem ter temos
            fazer faz posso pode quero quer queria gostaria vou vai não sim mais
            muito também já então aqui ali lá agora bem bom boa dia olá obrigado
            obrigada tudo nada entre todo dois sei deve mal
        """,
        "ru": "",
    }.items()
}

_WORD_RE = re.compile(r"[^\W\d_]+")
_CYRILLIC_RE = re.compile(r"[\u0400-\u04ff]")

# Speech in the picked language that goes in front of the second decode. The gap
# keeps its last word and the first word of the utterance apart.
_LEAD_IN_GAP_S = 0.3
_lead_ins: dict = {}


def is_other_language(text: str, language: str) -> bool:
    """Whether ``text`` is clearly not in ``language``.

    False when unsure, which for an utterance of one or two words is the rule.
    """
    words = _WORD_RE.findall(text.lower())
    if not words or language not in _WORDS:
        return False
    cyrillic = sum(bool(_CYRILLIC_RE.search(word)) for word in words)
    if language == "ru":
        return cyrillic == 0 and len(words) >= 2
    if cyrillic:
        return cyrillic > len(words) / 2

    own = sum(word in _WORDS[language] for word in words)
    other = max(
        sum(word in known for word in words)
        for code, known in _WORDS.items() if code != language
    )
    # Three words or fewer carry at most a hit or two, so one has to do.
    return other - own >= (1 if len(words) <= 3 else 2)


def _lead_in(language: str, sample_rate: int):
    """The speech sample for ``language`` plus the gap, or ``None`` without one."""
    if language not in _lead_ins:
        import numpy as np

        samples = None
        try:
            with wave.open(str(_resolve_model_path(f"lead_in_{language}.wav"))) as wav:
                if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (sample_rate, 1, 2):
                    raise ValueError("expected 16-bit mono at the model's sample rate")
                pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")
                if len(pcm) < wav.getnframes() or not pcm.any():
                    raise ValueError("cut off or silent")
            samples = np.concatenate([
                pcm.astype(np.float32) / 32768.0,
                np.zeros(int(sample_rate * _LEAD_IN_GAP_S), dtype=np.float32),
            ])
        except Exception as e:  # a damaged file must not cost the utterance
            logger.warning("No speech sample for %s, live text is not checked: %s", language, e)
        _lead_ins[language] = samples
    return _lead_ins[language]


def transcribe_in_language(
    samples,
    language: Optional[str],
    transcribe_samples: Callable[..., dict],
    sample_rate: int = 16000,
    may_retry: Callable[[float, float], bool] = lambda seconds, pace: True,
) -> Optional[str]:
    """Text of one live utterance, in ``language`` where that was spoken.

    ``transcribe_samples`` is the one from ``src.parakeet``. With "auto" or a
    language Parakeet does not offer, this is a plain decode. ``None`` means
    that somebody spoke but it is unclear what they said. ``may_retry`` gets
    the seconds the second decode will take, about, and the seconds of work the
    first took per second of audio. It can refuse the second decode.
    """
    started = time.monotonic()
    result = transcribe_samples(samples, language=language) or {}
    text = (result.get("text") or "").strip()
    seconds = time.monotonic() - started
    if not (text and language and result.get("unsure") and is_other_language(text, language)):
        return text
    lead_in = _lead_in(language, sample_rate)
    if lead_in is None:
        return text
    # A decode has a fixed cost, so many times the audio is not many times the work.
    expected = seconds * min(2, 1 + len(lead_in) / len(samples))
    if not may_retry(expected, seconds * sample_rate / len(samples)):
        return None

    import numpy as np

    # The model normalises over its whole input, so a loud sample would drown a
    # quiet speaker.
    lead_in = lead_in * (np.max(np.abs(samples)) / np.max(np.abs(lead_in)))
    try:
        result = transcribe_samples(
            np.concatenate([lead_in, samples]).astype(np.float32),
            language=language,
            # Half the gap: token times can be off by a frame or two either way.
            skip_seconds=len(lead_in) / sample_rate - _LEAD_IN_GAP_S / 2,
        ) or {}
    except Exception as e:
        logger.warning("Second decode failed, keeping the first text: %s", e)
        return text
    again = (result.get("text") or "").strip()
    if not any(char.isalnum() for char in again):
        return None
    return text if is_other_language(again, language) else again
