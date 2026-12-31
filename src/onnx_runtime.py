"""ONNX Runtime without its built-in telemetry.

Microsoft's official builds send usage events by default, whatever the user
chose in Steno's settings. Since 1.29 the Linux wheel uploads them itself, and
importing the package is enough to start that, so the variable has to be set
before the first import. The Windows wheel hands its events to the operating
system instead and ignores that variable. The API call stops them, but Windows
can switch them on again while the process runs (telemetry.cc,
ORT_TL_EtwEnableCallback), and the first ones are out by then. Only with the
internal ORT_RUNNING_UNIT_TESTS (1.31 and later) does the telemetry provider
never register with Windows; the variable is read for nothing but telemetry.
The separate logging provider still registers. Check all of this when raising
the onnxruntime limit in requirements.txt.

Import onnxruntime from here, and import this module before anything that
imports onnxruntime itself (onnx_asr).
"""

from __future__ import annotations

import os
import sys

os.environ["ORT_DISABLE_TELEMETRY"] = "1"
if sys.platform == "win32":
    os.environ["ORT_RUNNING_UNIT_TESTS"] = "1"

import onnxruntime as ort  # noqa: E402

ort.disable_telemetry_events()
