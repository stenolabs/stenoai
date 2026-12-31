import { describe, test, expect } from 'vitest';
import { redactDiagnostics } from '@/lib/redactDiagnostics';

// Redaction is defense-in-depth on top of PR1's source reduction. These tests
// pin the four rules (home dir both platforms, custom storage root, data-dir
// basename, URL host-masking), idempotence, and - just as important - that
// ordinary prose is left untouched. Each `redact` helper redacts a single line.
const redact = (line: string, storageRoot?: string): string =>
  redactDiagnostics([line], { storageRoot })[0];

describe('redactDiagnostics - home dir', () => {
  test('macOS /Users/<name>/ -> ~/ (any username, generically)', () => {
    expect(redact('SAVED:/Users/alice/Documents/notes.txt')).toBe('SAVED:~/Documents/notes.txt');
    expect(redact('opened /Users/bob.smith/thing')).toBe('opened ~/thing');
  });

  test('the default app-support path collapses under home', () => {
    expect(
      redact('SAVED:/Users/alice/Library/Application Support/stenoai/output/x.md'),
    ).toBe('SAVED:~/Library/Application Support/stenoai/output/<redacted>.md');
  });

  test('Windows C:\\Users\\<name>\\ -> ~\\ (case-insensitive drive)', () => {
    expect(redact('SAVED:C:\\Users\\Alice\\Documents\\notes.txt')).toBe(
      'SAVED:~\\Documents\\notes.txt',
    );
    expect(redact('path d:\\Users\\bob\\thing')).toBe('path ~\\thing');
  });

  test('Linux /home/<name>/, /var/home/<name>/ and /root/ -> ~/', () => {
    expect(redact('SAVED:/home/alice/.config/stenoai/output/x.md')).toBe(
      'SAVED:~/.config/stenoai/output/<redacted>.md',
    );
    // Fedora Atomic and Silverblue keep home under /var/home.
    expect(redact('opened /var/home/bob.smith/thing')).toBe('opened ~/thing');
    expect(redact('spawn /root/Steno.AppImage')).toBe('spawn ~/Steno.AppImage');
    expect(redact('cwd=/home/alice/x and /home/carol/y')).toBe('cwd=~/x and ~/y');
  });

  test('a Linux home without a trailing slash, in a file URL or in JSON', () => {
    expect(redact('HOME=/home/alice')).toBe('HOME=~');
    expect(redact("stat '/var/home/bob.smith'")).toBe("stat '~'");
    expect(redact('HOME=/root')).toBe('HOME=~');
    expect(redact('at file:///home/alice/app/main.js:10')).toBe('at file:///~/app/main.js:10');
    expect(redact('at FILE:///root/app.js')).toBe('at FILE:///~/app.js');
    expect(redact('db sqlite:///home/alice/steno.db')).toBe('db sqlite:///~/steno.db');
    expect(redact('{"stdout":"HOME=/home/alice\\nPATH=/usr/bin"}')).toBe(
      '{"stdout":"HOME=~\\nPATH=/usr/bin"}',
    );
    expect(redact('INFO|/home/alice|ENOENT')).toBe('INFO|~|ENOENT');
    expect(redact('{"stdout":"/home/alice\\n/home/bob"}')).toBe('{"stdout":"~\\n~"}');
    expect(redact('{"stderr":"\\t/var/home/bob/app.py:42"}')).toBe('{"stderr":"\\t~/app.py:42"}');
    expect(redact('GET /open?dir=/home/alice&view=list')).toBe('GET /open?dir=~&view=list');
    expect(redact('cd /root&&ls')).toBe('cd ~&&ls');
    // An escaped backslash before n is not a line break; one more backslash
    // makes it one again. And \/ stays valid JSON.
    expect(redact('{"p":"a\\\\n/home/alice/x"}')).toBe('{"p":"a\\\\n/home/alice/x"}');
    expect(redact('{"p":"a\\\\\\n/home/alice/x"}')).toBe('{"p":"a\\\\\\n~/x"}');
    expect(redact('open file:///home/alice?x=1#top')).toBe('open file:///~?x=1#top');
    expect(redact('open file:///home/alice#top')).toBe('open file:///~#top');
    expect(redact('{"home":"\\/root"}')).toBe('{"home":"\\/root"}');
    expect(redact('{"home":"/home/alice","app":"/usr/bin/steno"}')).toBe(
      '{"home":"~","app":"/usr/bin/steno"}',
    );
    expect(redact('XDG_DATA_DIRS=/home/alice/.local/share:/usr/share')).toBe(
      'XDG_DATA_DIRS=~/.local/share:/usr/share',
    );
  });

  test('a home or root segment inside a longer path is left alone', () => {
    expect(redact('mounted /srv/home/shared/x')).toBe('mounted /srv/home/shared/x');
    expect(redact('chroot /mnt/root/etc')).toBe('chroot /mnt/root/etc');
    expect(redact('mounted /mnt/donné/home/shared/x')).toBe('mounted /mnt/donné/home/shared/x');
    expect(redact('mounted /mnt/donne\u0301/home/shared/x')).toBe('mounted /mnt/donne\u0301/home/shared/x');
    expect(redact('install ${DESTDIR}/root/etc')).toBe('install ${DESTDIR}/root/etc');
    expect(redact('find /mnt/*/home/shared')).toBe('find /mnt/*/home/shared');
    expect(redact('opened /opt/c++/root/include')).toBe('opened /opt/c++/root/include');
    expect(redact('/usr/share/rootfs/x')).toBe('/usr/share/rootfs/x');
    expect(redact('/rootfs/x')).toBe('/rootfs/x');
  });
});

describe('redactDiagnostics - custom storage root', () => {
  test('literal storage root outside home -> ~', () => {
    const root = '/Volumes/NAS/steno';
    expect(redact(`SAVED:${root}/recordings/Weekly Sync.webm`, root)).toBe(
      'SAVED:~/recordings/<redacted>.webm',
    );
  });

  test('storage root is regex-escaped (special chars are literal)', () => {
    const root = '/Volumes/My (Backup)/steno+data';
    expect(redact(`at ${root}/output/report.md end`, root)).toBe(
      'at ~/output/<redacted>.md end',
    );
  });

  test('storage root under home is hidden whole (root rule runs before home)', () => {
    const root = '/Users/alice/steno-data';
    expect(redact(`SAVED:${root}/transcripts/Board Meeting.txt`, root)).toBe(
      'SAVED:~/transcripts/<redacted>.txt',
    );
  });

  test('empty storage root is a no-op', () => {
    expect(redact('nothing here', '')).toBe('nothing here');
  });

  test('trailing-slash storage root still lets the data-dir rule redact', () => {
    // Without stripping the trailing slash the literal replace yields
    // `~output/Board.md` (no separator) and the basename survives.
    const root = '/Volumes/Client Acme/steno/';
    expect(redact(`SAVED:${root}output/Board.md`, root)).toBe(
      'SAVED:~/output/<redacted>.md',
    );
  });
});

describe('redactDiagnostics - data-dir basename', () => {
  test('basename with spaces, extension preserved (output)', () => {
    expect(redact('SAVED:/Users/alice/x/output/Weekly Team Sync_report.md')).toBe(
      'SAVED:~/x/output/<redacted>.md',
    );
  });

  test('basename with spaces + unicode (recordings)', () => {
    expect(redact('SAVED:/Users/alice/x/recordings/sysaudio-1783-Wöchentliche Besprechung.webm')).toBe(
      'SAVED:~/x/recordings/<redacted>.webm',
    );
  });

  test('transcripts dir, quoted command echo', () => {
    expect(redact('$ stenoai reprocess "/Users/alice/x/transcripts/Board Meeting Q3.txt"')).toBe(
      '$ stenoai reprocess "~/x/transcripts/<redacted>.txt"',
    );
  });

  test('multi-dot basename keeps only the final extension', () => {
    expect(redact('SAVED:/Users/a/x/output/report.v2.final.json')).toBe(
      'SAVED:~/x/output/<redacted>.json',
    );
  });

  test('no-extension single-token basename is redacted to <redacted>', () => {
    expect(redact('SAVED:/Users/a/x/recordings/rawclip')).toBe(
      'SAVED:~/x/recordings/<redacted>',
    );
  });

  test('no-extension basename WITH spaces redacts whole (end-of-line)', () => {
    expect(redact('SAVED:/Users/a/x/output/Weekly Sync')).toBe(
      'SAVED:~/x/output/<redacted>',
    );
  });

  test('no-extension basename WITH spaces redacts whole (quoted)', () => {
    expect(redact('reprocess "/Users/a/x/output/Weekly Sync"')).toBe(
      'reprocess "~/x/output/<redacted>"',
    );
  });

  test('no-extension basename WITH spaces redacts whole (followed by ;)', () => {
    expect(redact('path=/Users/a/x/transcripts/Board Meeting Q3;next')).toBe(
      'path=~/x/transcripts/<redacted>;next',
    );
  });

  test('does not touch a similarly-named word without a leading separator', () => {
    expect(redact('the throughput/output ratio')).toBe('the throughput/output ratio');
  });
});

describe('redactDiagnostics - URLs', () => {
  test('strips user:pass@ credentials and path, keeps scheme+host+port', () => {
    expect(redact('POST https://alice:secret@ollama.corp.internal:11434/api/x')).toBe(
      'POST https://ollama.corp.internal:11434',
    );
  });

  test('host-only URL with a path is reduced to scheme+host', () => {
    expect(redact('GET http://ollama.corp.internal/api/tags?x=1')).toBe(
      'GET http://ollama.corp.internal',
    );
  });

  test('plain host+port with no path is preserved as-is', () => {
    expect(redact('remote https://ollama.corp.internal:11434')).toBe(
      'remote https://ollama.corp.internal:11434',
    );
  });

  test('URL inside JSON does not swallow the following field or path', () => {
    expect(
      redact('{"url":"https://u:p@host/api","path":"/Users/a/x/output/Board.md"}'),
    ).toBe('{"url":"https://host","path":"~/x/output/<redacted>.md"}');
  });
});

describe('redactDiagnostics - scheme-less credentials', () => {
  test('strips user:pass@ AND the trailing path/query, keeping host[:port]', () => {
    // The path/query can carry a secret (?token=...), so - like the scheme'd URL
    // rule - the scheme-less rule keeps only host[:port].
    expect(redact('connecting alice:secret@ollama.corp:11434/api/tags?token=SECRET')).toBe(
      'connecting ollama.corp:11434',
    );
  });

  test('strips user@ and the path before a dotted host without a port', () => {
    expect(redact('login bob@ollama.corp.internal/api')).toBe('login ollama.corp.internal');
  });

  test('does not swallow across a delimiter (JSON) when stripping the path', () => {
    expect(redact('{"dsn":"alice:secret@ollama.corp:11434/api","k":"v"}')).toBe(
      '{"dsn":"ollama.corp:11434","k":"v"}',
    );
  });

  test('leaves ordinary word@word prose untouched (no host-shape after @)', () => {
    expect(redact('see foo@bar in the log')).toBe('see foo@bar in the log');
  });
});

describe('redactDiagnostics - names that slipped through', () => {
  const lines: Array<[string, string]> = [
    // Python prints a path with every backslash doubled.
    [
      "STDERR: FileNotFoundError: [Errno 2] No such file: 'C:\\\\Users\\\\alice\\\\stenoai\\\\transcripts\\\\Acme Call.txt'",
      "STDERR: FileNotFoundError: [Errno 2] No such file: '~\\\\stenoai\\\\transcripts\\\\<redacted>.txt'",
    ],
    ["STDERR: Access is denied: 'D:\\\\Notes\\\\output\\\\Acme Call.md'", "STDERR: Access is denied: '~\\\\output\\\\<redacted>.md'"],
    ['USERPROFILE=C:\\Users\\alice', 'USERPROFILE=~'],
    // A recording's name without its folder.
    [
      '[sysaudio] opened sysaudio-1767200000000-Acme_Call.webm for incremental write',
      '[sysaudio] opened sysaudio-1767200000000-<redacted>.webm for incremental write',
    ],
    // An imported file keeps its own name, dots included.
    ['SAVED:/home/alice/x/output/Budget v1.2 with Anna_summary.md', 'SAVED:~/x/output/<redacted>.md'],
    ['SAVED:/home/alice/x/output/Call Dr.Meier about layoffs_summary.md', 'SAVED:~/x/output/<redacted>.md'],
  ];

  test.each(lines)('%s', (line, expected) => {
    const once = redact(line, 'D:\\Notes');
    expect(once).toBe(expected);
    expect(redact(once, 'D:\\Notes')).toBe(expected);
  });
});

describe('redactDiagnostics - idempotence + no over-redaction', () => {
  test('redact(redact(x)) === redact(x)', () => {
    const lines = [
      'SAVED:/Users/alice/Library/Application Support/stenoai/output/Weekly Team Sync_report.md',
      'POST https://alice:secret@ollama.corp.internal:11434/api/x',
      'SAVED:C:\\Users\\Alice\\x\\recordings\\Board Meeting.webm',
      'SAVED:/Volumes/NAS/steno/transcripts/Standup.txt',
      'SAVED:/Volumes/NAS/steno/output/Weekly Sync',
      'connecting alice:secret@ollama.corp:11434/x',
      '{"url":"https://u:p@host/api","path":"/Volumes/NAS/steno/output/Board.md"}',
      'at file:///home/alice/app/main.js:10',
      'SAVED:/var/home/bob/.config/stenoai/output/Standup.md',
      'HOME=/root',
    ];
    const opts = { storageRoot: '/Volumes/NAS/steno/' };
    const once = redactDiagnostics(lines, opts);
    const twice = redactDiagnostics(once, opts);
    expect(twice).toEqual(once);
  });

  test('ordinary prose is left completely untouched', () => {
    expect(redact('the quick brown fox jumps over the lazy dog')).toBe(
      'the quick brown fox jumps over the lazy dog',
    );
    expect(redact('HEARTBEAT: 42s elapsed, exit code 0')).toBe(
      'HEARTBEAT: 42s elapsed, exit code 0',
    );
  });

  test('returns a new array, does not mutate the input', () => {
    const input = ['/Users/alice/x'];
    const out = redactDiagnostics(input);
    expect(input).toEqual(['/Users/alice/x']);
    expect(out).toEqual(['~/x']);
  });
});

describe('redactDiagnostics - names that hold an extension, AWS names', () => {
  test.each([
    ['SAVED:/home/a/x/output/Team.wav (Acme)_summary.md', 'SAVED:~/x/output/<redacted>.md'],
    ['SAVED:/home/a/x/recordings/Team.wav (Acme).mp3', 'SAVED:~/x/recordings/<redacted>.mp3'],
    ['/home/a/x/recordings/Call Dr.Meier about layoffs.aiff', '~/x/recordings/<redacted>.aiff'],
    ['/home/a/x/output/Call Dr.Meier_summary.md.tmp-1767200000000', '~/x/output/<redacted>.tmp'],
    ['/x/output/Team.wav, Acme_summary.md', '/x/output/<redacted>.md'],
    ["/x/recordings/Team.wav O'Brien.mp3", '/x/recordings/<redacted>.mp3'],
    [
      '/x/output/Budget v1.2 with Anna_summary.md.bak-20261201123456-0123456789abcdef0123456789abcdef',
      '/x/output/<redacted>.bak',
    ],
    ['/x/output/Call Dr.Meier_reports.json.corrupt-20260717101530', '/x/output/<redacted>.corrupt'],
    ['USERPROFILE=C:\\Users\\Alice Smith', 'USERPROFILE=~'],
    ["No such file: 'C:\\Users\\Alice Smith'", "No such file: '~'"],
    ['home=C:\\Users\\Alice Smith; PATH=C:\\Windows', 'home=~; PATH=C:\\Windows'],
    ['SAVED:C:\\Users\\a+b (Acme) [x]\\log.txt', 'SAVED:~\\log.txt'],
    ['stat C:\\Users\\Alice Smith: permission denied', 'stat ~: permission denied'],
    ['home=C:\\Users\\alice PATH=C:\\Windows', 'home=~ PATH=C:\\Windows'],
    ['/x/output/Budget v1.2 with Anna_summary.md.tmp-123: missing', '/x/output/<redacted>.tmp: missing'],
    ['home=C:\\Users\\Alice Smith mode=auto', 'home=~'],
    // A drive letter or scheme behind it must stay, or the next name is missed.
    ['copy C:\\Users\\alice C:\\Users\\bob\\notes.txt', 'copy ~ ~\\notes.txt'],
    ['C:\\Users\\alice (C:\\Users\\alice\\x\\log.txt)', '~ (~\\x\\log.txt)'],
    ['C:\\Users\\alice file:///home/bob/app.js', '~ file:///~/app.js'],
    ['cwd=C:\\Users\\alice, log=.\\logs', 'cwd=~, log=.\\logs'],
    [
      'region=eu-central-1 profile=arn:aws:bedrock:eu-central-1:123456789012:application-inference-profile/abc',
      'region=eu-central-1 profile=arn:<redacted>',
    ],
    ['POST /model/arn%3Aaws%3Abedrock%3Aus-east-1%3A123456789012%3Ax/converse', 'POST /model/arn:<redacted>'],
  ])('%s', (line, expected) => {
    expect(redact(line)).toBe(expected);
    expect(redact(expected)).toBe(expected);
  });
});
