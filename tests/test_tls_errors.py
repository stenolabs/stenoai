"""Fixed, leak-free descriptions of TLS certificate failures (#549, #601)."""
import ssl
import unittest
import urllib.error

from src import tls_errors


def _cert_error(code=None, text="[SSL: CERTIFICATE_VERIFY_FAILED] /Users/someone/ca.pem"):
    error = ssl.SSLCertVerificationError(1, text)
    if code is not None:
        error.verify_code = code
    return error


class TlsErrorsTests(unittest.TestCase):
    def test_urllib_wraps_the_ssl_error_in_reason(self):
        wrapped = urllib.error.URLError(_cert_error(10))
        self.assertTrue(tls_errors.is_certificate_error(wrapped))
        self.assertEqual(tls_errors.certificate_reason(wrapped), "certificate expired")

    def test_chained_and_text_only_errors_are_recognised(self):
        try:
            try:
                raise _cert_error(62)
            except ssl.SSLError as inner:
                raise ConnectionError("wrapped") from inner
        except ConnectionError as outer:
            self.assertTrue(tls_errors.is_certificate_error(outer))
            self.assertEqual(tls_errors.certificate_reason(outer), "certificate hostname mismatch")
        self.assertTrue(tls_errors.is_certificate_error(Exception("unable to get local issuer certificate")))
        self.assertFalse(tls_errors.is_certificate_error(ConnectionRefusedError("refused")))

    def test_description_never_contains_raw_text(self):
        message = tls_errors.describe_certificate_failure(_cert_error(20), "Hugging Face")
        self.assertEqual(
            message,
            "TLS certificate verification failed while contacting Hugging Face "
            "(certificate issuer is not trusted)",
        )
        self.assertEqual(
            tls_errors.describe_certificate_failure(_cert_error(), "Hugging Face"),
            "TLS certificate verification failed while contacting Hugging Face",
        )
        self.assertNotIn("/Users", message)

    def test_unknown_or_non_integer_verify_codes_give_no_reason(self):
        self.assertIsNone(tls_errors.certificate_reason(_cert_error(999)))
        self.assertIsNone(tls_errors.certificate_reason(_cert_error("20")))


if __name__ == "__main__":
    unittest.main()
