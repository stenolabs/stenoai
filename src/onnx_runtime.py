"""ONNX Runtime without its built-in telemetry.

Microsoft's official builds send usage events by default, whatever the user
chose in Steno's settings. Since 1.29 the Linux wheel uploads them itself, and
importing the package is enough to start that, so the variable has to be set
before the first import. The Windows wheel hands its events to the operating
system instead and ignores the variable, so it is told through the API.

Import onnxruntime from here, and import this module before anything that
imports onnxruntime itself (onnx_asr).
"""

from __future__ import annotations

import os

os.environ["ORT_DISABLE_TELEMETRY"] = "1"

import onnxruntime as ort  # noqa: E402

ort.disable_telemetry_events()
