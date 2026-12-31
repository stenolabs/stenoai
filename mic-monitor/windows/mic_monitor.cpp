// Metadata-only Core Audio observer. No IAudioCaptureClient, sample reads,
// window titles, command lines, credentials, or remote services.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <mmdeviceapi.h>
#include <audiopolicy.h>
#include <audioclient.h>
#include <wrl/client.h>
#include <atomic>
#include <iostream>
#include <mutex>
#include <string>
#include <vector>
#include <algorithm>
#include <memory>
#include <cwctype>
#include <appmodel.h>
#ifdef STENOAI_MONITOR_TEST
#include <tlhelp32.h>
#include <psapi.h>
#endif
#include <map>
using Microsoft::WRL::ComPtr;

static HANDLE wakeEvent;
static std::atomic<bool> stopping{false};
#ifdef STENOAI_MONITOR_TEST
static unsigned long processScans = 0;
#endif
static BOOL WINAPI stopHandler(DWORD) { stopping = true; SetEvent(wakeEvent); return TRUE; }

// Each endpoint owns its registration and the session references delivered by
// notifications. Enumerators alone can miss newly created sessions (Microsoft).
class Sessions final : public IAudioSessionNotification {
    std::atomic<ULONG> refs{1};
public:
    std::mutex mutex;
    struct Entry { ComPtr<IAudioSessionControl> control; ComPtr<IUnknown> identity; };
    std::vector<Entry> controls;
    std::atomic<bool> overflow{false};
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG n = --refs; if (!n) delete this; return n; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** out) override {
        if (!out) return E_POINTER;
        *out = nullptr;
        if (id == __uuidof(IUnknown) || id == __uuidof(IAudioSessionNotification)) {
            *out = static_cast<IAudioSessionNotification*>(this); AddRef(); return S_OK;
        }
        return E_NOINTERFACE;
    }
    HRESULT STDMETHODCALLTYPE OnSessionCreated(IAudioSessionControl* session) override {
        std::lock_guard<std::mutex> lock(mutex);
        ComPtr<IUnknown> identity;
        if (FAILED(session->QueryInterface(IID_PPV_ARGS(&identity)))) return E_NOINTERFACE;
        for (const auto& existing : controls) if (existing.identity.Get() == identity.Get()) return S_OK;
        // Hard bound: fail closed when a pathological endpoint exceeds it.
        if (controls.size() >= 512) { overflow = true; return S_OK; }
        ComPtr<IAudioSessionControl> s = session;
        controls.push_back({s, identity});
        SetEvent(wakeEvent);
        return S_OK;
    }
};

struct Endpoint {
    ComPtr<IAudioSessionManager2> manager;
    ComPtr<Sessions> sessions;
    EDataFlow flow;
    ~Endpoint() { if (manager && sessions) manager->UnregisterSessionNotification(sessions.Get()); }
};

static std::string allowedName(std::wstring name) {
    std::transform(name.begin(), name.end(), name.begin(), ::towlower);
    static const wchar_t* names[] = { L"ms-teams.exe", L"teams.exe", L"zoom.exe", L"webex.exe",
        L"webexmta.exe", L"ciscocollabhost.exe", L"slack.exe", L"msteamsvdi.exe", L"hdxrtcengine.exe", L"hdxrtcmediaengine.exe", L"hdxteams.exe",
        L"discord.exe", L"discordptb.exe", L"discordcanary.exe",
        L"wfica32.exe", L"selfservice.exe", L"receiver.exe", L"chrome.exe", L"msedge.exe", L"firefox.exe", L"brave.exe",
        L"vivaldi.exe", L"opera.exe",
#ifdef STENOAI_MONITOR_TEST
        L"powershell.exe", L"pwsh.exe", L"wmplayer.exe", L"soundrecorder.exe",
#endif
    };
    for (auto allowed : names) if (name == allowed) {
        std::string ascii;
        for (auto c : name) ascii += static_cast<char>(c);
        return ascii;
    }
    return "unknown";
}

static std::string processName(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return "unknown";
    wchar_t path[32768]; DWORD count = 32768;
    BOOL ok = QueryFullProcessImageNameW(process, 0, path, &count);
    wchar_t family[256]; UINT32 familySize = 256;
    const bool teamsPackage = GetPackageFamilyName(process, &familySize, family) == ERROR_SUCCESS
        && std::wstring(family) == L"MSTeams_8wekyb3d8bbwe";
    CloseHandle(process);
    if (!ok) return "unknown";
    std::wstring name(path, count);
    auto slash = name.find_last_of(L"\\/");
    if (slash != std::wstring::npos) name.erase(0, slash + 1);
    std::transform(name.begin(), name.end(), name.begin(), ::towlower);
    // Some packaged Teams WebView media processes retain the Teams package
    // identity. Only that exact OS identity qualifies; generic WebView does not.
    if (name == L"msedgewebview2.exe" && teamsPackage) return "ms-teams.exe";
    // Emit only fixed public executable names. Unknown/private names never leave
    // this process. An executable name is a heuristic, not an authenticity claim.
    return allowedName(name);
}

#ifdef STENOAI_MONITOR_TEST
// Only explicit diagnostics enumerate idle processes, at most once every five
// seconds. Never read command lines, modules, window titles or arbitrary paths.
static std::string diagnosticProcesses() {
    ++processScans;
    HANDLE list = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (list == INVALID_HANDLE_VALUE) return "null";
    PROCESSENTRY32W entry{}; entry.dwSize = sizeof(entry);
    std::string rows; size_t count = 0;
    BOOL more = Process32FirstW(list, &entry);
    while (more) {
        auto name = allowedName(entry.szExeFile);
        if (name != "unknown") {
            if (++count > 512) { CloseHandle(list); return "null"; }
            if (!rows.empty()) rows += ',';
            rows += "{\"pid\":" + std::to_string(entry.th32ProcessID) + ",\"process\":\"" + name + "\"}";
        }
        more = Process32NextW(list, &entry);
    }
    DWORD error = GetLastError();
    CloseHandle(list);
    return error == ERROR_NO_MORE_FILES ? "[" + rows + "]" : "null";
}

#endif

static bool discover(IMMDeviceEnumerator* enumerator, std::vector<std::unique_ptr<Endpoint>>& endpoints) {
    endpoints.clear();
    ComPtr<IMMDeviceCollection> devices;
    if (FAILED(enumerator->EnumAudioEndpoints(eAll, DEVICE_STATE_ACTIVE, &devices))) return false;
    UINT count = 0;
    if (FAILED(devices->GetCount(&count)) || count > 256) return false;
    bool healthy = true, captureAvailable = false, renderAvailable = false;
    for (UINT i = 0; i < count; ++i) {
        ComPtr<IMMDevice> device; ComPtr<IMMEndpoint> endpoint;
        auto item = std::make_unique<Endpoint>();
        if (FAILED(devices->Item(i, &device)) || FAILED(device.As(&endpoint)) ||
            FAILED(endpoint->GetDataFlow(&item->flow)) ||
            FAILED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr,
                reinterpret_cast<void**>(item->manager.GetAddressOf())))) { healthy = false; continue; }
        item->sessions.Attach(new Sessions());
        if (FAILED(item->manager->RegisterSessionNotification(item->sessions.Get()))) { healthy = false; continue; }
        ComPtr<IAudioSessionEnumerator> sessions;
        int size = 0;
        if (FAILED(item->manager->GetSessionEnumerator(&sessions)) || FAILED(sessions->GetCount(&size)) || size > 512) {
            healthy = false; continue;
        }
        for (int j = 0; j < size; ++j) {
            ComPtr<IAudioSessionControl> session;
            if (SUCCEEDED(sessions->GetSession(j, &session))) item->sessions->OnSessionCreated(session.Get());
            else healthy = false;
        }
        captureAvailable |= item->flow == eCapture;
        renderAvailable |= item->flow == eRender;
        endpoints.push_back(std::move(item));
    }
    // Losing just the capture or render side is an observation outage too.
    // Do not let a still-present endpoint falsely prove that a meeting ended.
    return healthy && (count == 0 || (captureAvailable && renderAvailable));
}

static bool shouldRediscover(ULONGLONG now, ULONGLONG refreshed, bool dirty) {
    return !refreshed || now - refreshed >= 30000 || (dirty && now - refreshed >= 1000);
}

class Devices final : public IMMNotificationClient {
    std::atomic<ULONG> refs{1};
public:
    std::atomic<bool> dirty{true};
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG n = --refs; if (!n) delete this; return n; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** out) override {
        if (!out) return E_POINTER; *out = nullptr;
        if (id == __uuidof(IUnknown) || id == __uuidof(IMMNotificationClient)) {
            *out = static_cast<IMMNotificationClient*>(this); AddRef(); return S_OK;
        }
        return E_NOINTERFACE;
    }
    HRESULT changed() { dirty = true; SetEvent(wakeEvent); return S_OK; }
    HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return changed(); }
    HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return changed(); }
    HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return changed(); }
    HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow, ERole, LPCWSTR) override { return changed(); }
    // Property changes (volume, format, names) can come in bursts. Waking for
    // each would write a snapshot per event; the next two-second round picks
    // the change up through the dirty flag instead.
    HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { dirty = true; return S_OK; }
};

static bool snapshot(const std::vector<std::unique_ptr<Endpoint>>& endpoints, bool healthy
#ifdef STENOAI_MONITOR_TEST
    , bool diagnostic
#endif
) {
    std::string rows;
    size_t emitted = 0;
    std::map<DWORD, std::string> names;
    for (auto& ep : endpoints) {
        std::lock_guard<std::mutex> lock(ep->sessions->mutex);
        if (ep->sessions->overflow) healthy = false;
        auto& controls = ep->sessions->controls;
        for (auto it = controls.begin(); it != controls.end();) {
            AudioSessionState state;
            HRESULT result = it->control->GetState(&state);
            if (FAILED(result)) { healthy = false; ++it; continue; }
            if (state == AudioSessionStateExpired) { it = controls.erase(it); continue; }
            if (state == AudioSessionStateActive) {
                ComPtr<IAudioSessionControl2> session; DWORD pid = 0;
                if (SUCCEEDED(it->control.As(&session)) && session->GetProcessId(&pid) == S_OK && pid != 0) {
                    if (++emitted > 512) { healthy = false; break; }
                    if (!rows.empty()) rows += ',';
                    if (!names.count(pid)) names[pid] = processName(pid);
                    rows += "{\"pid\":" + std::to_string(pid) + ",\"process\":\"" + names[pid] +
                        "\",\"direction\":\"" + (ep->flow == eCapture ? "capture" : "render") + "\",\"active\":true}";
                }
            }
            ++it;
        }
    }
    std::string extra;
#ifdef STENOAI_MONITOR_TEST
    if (diagnostic) {
        static ULONGLONG checked = 0; static std::string processes = "null";
        if (!checked || GetTickCount64() - checked >= 5000) { processes = diagnosticProcesses(); checked = GetTickCount64(); }
        extra = ",\"processes\":" + processes;
        PROCESS_MEMORY_COUNTERS_EX memory{}; memory.cb = sizeof(memory);
        DWORD handles = 0; FILETIME created{}, exited{}, kernel{}, user{};
        if (GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory), sizeof(memory)) &&
            GetProcessHandleCount(GetCurrentProcess(), &handles) && GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user)) {
            ULARGE_INTEGER k{}, u{}; k.LowPart = kernel.dwLowDateTime; k.HighPart = kernel.dwHighDateTime;
            u.LowPart = user.dwLowDateTime; u.HighPart = user.dwHighDateTime;
            extra += ",\"statistics\":{\"privateBytes\":" + std::to_string(memory.PrivateUsage) +
                ",\"workingSetBytes\":" + std::to_string(memory.WorkingSetSize) + ",\"handles\":" + std::to_string(handles) +
                ",\"cpuMs\":" + std::to_string((k.QuadPart + u.QuadPart) / 10000) + ",\"processScans\":" + std::to_string(processScans) + "}";
        }
    }
#endif
    std::cout << "{\"schemaVersion\":1,\"type\":\"snapshot\",\"healthy\":" << (healthy ? "true" : "false")
        << ",\"endpoints\":" << endpoints.size() << ",\"sessions\":[" << rows << "]" << extra << "}" << std::endl;
    return std::cout.good();
}

#ifdef STENOAI_MONITOR_TEST
// Explicit hardware exerciser: starts shared capture/render sessions, reads no
// microphone buffers and writes only silence. It cannot prove app attribution.
static int simulate(IMMDeviceEnumerator* enumerator, DWORD seconds, const std::wstring& mode) {
    std::vector<ComPtr<IAudioClient>> clients;
    for (auto flow : {eCapture, eRender}) {
        if ((mode == L"capture" && flow != eCapture) || (mode == L"render" && flow != eRender)) continue;
        ComPtr<IMMDevice> device; ComPtr<IAudioClient> client; WAVEFORMATEX* format = nullptr;
        if (FAILED(enumerator->GetDefaultAudioEndpoint(flow, eCommunications, &device)) ||
            FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                reinterpret_cast<void**>(client.GetAddressOf()))) || FAILED(client->GetMixFormat(&format))) return 3;
        HRESULT hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 10000000, 0, format, nullptr);
        CoTaskMemFree(format);
        if (FAILED(hr)) return 4;
        if (flow == eRender) {
            ComPtr<IAudioRenderClient> render; UINT32 size = 0; BYTE* buffer = nullptr;
            if (FAILED(client->GetService(IID_PPV_ARGS(&render))) || FAILED(client->GetBufferSize(&size)) ||
                FAILED(render->GetBuffer(size, &buffer)) || FAILED(render->ReleaseBuffer(size, AUDCLNT_BUFFERFLAGS_SILENT))) return 4;
        }
        if (FAILED(client->Start())) return 4;
        clients.push_back(client);
    }
    WaitForSingleObject(wakeEvent, seconds * 1000);
    for (auto& client : clients) client->Stop();
    return 0;
}

#endif

int wmain(int argc, wchar_t** argv) {
    bool once = false;
    DWORD parentPid = 0;
#ifdef STENOAI_MONITOR_TEST
    bool diagnostic = false, simulation = false;
    DWORD seconds = 10; std::wstring mode = L"duplex";
#endif
    for (int i = 1; i < argc; ++i) {
        const std::wstring option = argv[i];
        if (option == L"--once") once = true;
#ifdef STENOAI_MONITOR_TEST
        else if (option == L"--diagnostic") diagnostic = true;
        else if (option == L"--simulate-audio") simulation = true;
        else if (option == L"--seconds" && i + 1 < argc) seconds = wcstoul(argv[++i], nullptr, 10);
        else if (option == L"--mode" && i + 1 < argc) mode = argv[++i];
#endif
        else if (option == L"--parent" && i + 1 < argc) {
            wchar_t* end = nullptr; unsigned long value = wcstoul(argv[++i], &end, 10);
            if (!end || *end || !value) return 6;
            parentPid = value;
        }
        else return 6;
    }
#ifdef STENOAI_MONITOR_TEST
    if (!seconds || seconds > 7200 || (mode != L"duplex" && mode != L"capture" && mode != L"render")) return 6;
#endif
    wakeEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!wakeEvent) return 1;
    SetConsoleCtrlHandler(stopHandler, TRUE);
    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) return 1;
    int result = 0;
    {
        ComPtr<IMMDeviceEnumerator> enumerator;
        if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator)))) result = 2;
#ifdef STENOAI_MONITOR_TEST
        else if (simulation) result = simulate(enumerator.Get(), seconds, mode);
#endif
        else {
            ComPtr<Devices> devices; devices.Attach(new Devices());
            if (FAILED(enumerator->RegisterEndpointNotificationCallback(devices.Get()))) result = 2;
            else {
                std::vector<std::unique_ptr<Endpoint>> endpoints;
                bool healthy = false;
                ULONGLONG refresh = 0;
                HANDLE parent = nullptr;
                if (parentPid) {
                    parent = OpenProcess(SYNCHRONIZE, FALSE, parentPid);
                    if (!parent) stopping = true;
                }
                while (!stopping && (!parent || WaitForSingleObject(parent, 0) == WAIT_TIMEOUT)) {
                    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
                    if (!once && GetFileType(input) == FILE_TYPE_PIPE) {
                        DWORD available = 0;
                        if (!PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr)) break;
                        if (available) {
                            char command[16]; DWORD read = 0;
                            if (!ReadFile(input, command, sizeof(command), &read, nullptr)) break;
                            if (read >= 4 && std::string(command, read).find("stop") != std::string::npos) break;
                        }
                    }
                    // Coalesce property-change storms without losing the pending
                    // refresh; state/default-device notifications also use this gate.
                    if (shouldRediscover(GetTickCount64(), refresh, devices->dirty.load())) {
                        devices->dirty = false;
                        healthy = discover(enumerator.Get(), endpoints); refresh = GetTickCount64();
                    }
                    if (!snapshot(endpoints, healthy
#ifdef STENOAI_MONITOR_TEST
                        , diagnostic
#endif
                    ) || once) break;
                    // Session additions/device changes wake immediately; state reconciliation
                    // every two seconds also handles mute, sleep/resume and missed callbacks.
                    WaitForSingleObject(wakeEvent, 2000);
                }
                if (parent) CloseHandle(parent);
                enumerator->UnregisterEndpointNotificationCallback(devices.Get());
            }
        }
    }
    CoUninitialize(); CloseHandle(wakeEvent);
    return result;
}
