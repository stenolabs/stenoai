// Compile without STENOAI_MONITOR_TEST: exercise the production contract
// without COM initialization or an installed audio endpoint.
#define wmain monitorMain
#include "mic_monitor.cpp"
#undef wmain

int wmain() {
    for (auto name : {L"powershell.exe", L"pwsh.exe", L"wmplayer.exe", L"soundrecorder.exe"}) {
        if (allowedName(name) != "unknown") return 1;
    }
    if (allowedName(L"CHROME.EXE") != "chrome.exe" ||
        allowedName(L"msteamsvdi.exe") != "msteamsvdi.exe" ||
        allowedName(L"private-app.exe") != "unknown") return 2;
    if (!shouldRediscover(5000, 0, false) || shouldRediscover(5500, 5000, true) ||
        !shouldRediscover(6000, 5000, true) || shouldRediscover(6000, 5000, false) ||
        !shouldRediscover(35000, 5000, false)) return 3;
    // A property change marks the endpoints for rediscovery without waking
    // the loop; a device change still wakes it.
    wakeEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!wakeEvent) return 4;
    Devices devices; devices.dirty = false;
    devices.OnPropertyValueChanged(nullptr, PROPERTYKEY{});
    if (!devices.dirty || WaitForSingleObject(wakeEvent, 0) != WAIT_TIMEOUT) return 5;
    devices.OnDeviceAdded(nullptr);
    if (WaitForSingleObject(wakeEvent, 0) != WAIT_OBJECT_0) return 6;
    CloseHandle(wakeEvent);
    return 0;
}
