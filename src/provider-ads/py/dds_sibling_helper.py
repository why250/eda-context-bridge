def _has_sibling_dds():
    my_pid = int(os.getpid())
    my_ppid = int(os.getppid())
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            TH32CS_SNAPPROCESS = 0x00000002

            class PROCESSENTRY32W(ctypes.Structure):
                _fields_ = [
                    ("dwSize", wintypes.DWORD),
                    ("cntUsage", wintypes.DWORD),
                    ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                    ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", wintypes.LONG),
                    ("dwFlags", wintypes.DWORD),
                    ("szExeFile", wintypes.WCHAR * 260),
                ]

            k32 = ctypes.windll.kernel32
            snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
            if snap == wintypes.HANDLE(-1).value:
                return False
            procs = []
            try:
                pe = PROCESSENTRY32W()
                pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
                if k32.Process32FirstW(snap, ctypes.byref(pe)):
                    while True:
                        procs.append((
                            int(pe.th32ProcessID),
                            int(pe.th32ParentProcessID),
                            str(pe.szExeFile).lower(),
                        ))
                        if not k32.Process32NextW(snap, ctypes.byref(pe)):
                            break
            finally:
                k32.CloseHandle(snap)

            my_exe = next((exe for pid, _ppid, exe in procs if pid == my_pid), "")
            parent_exe = next((exe for pid, _ppid, exe in procs if pid == my_ppid), "")
            if "hpeesofde" not in my_exe and "hpeesofemx" not in parent_exe:
                return True
            return any(ppid == my_ppid and "hpeesofdds" in exe for _pid, ppid, exe in procs)
        except Exception:
            return False

    if not os.path.exists("/proc"):
        return True
    my_ppid_str = str(my_ppid)
    try:
        for entry in os.scandir("/proc"):
            if not entry.name.isdigit():
                continue
            try:
                stat_txt = Path(entry.path, "stat").read_text(encoding="utf-8", errors="ignore")
                lp = stat_txt.find("(")
                rp = stat_txt.rfind(")")
                if lp == -1 or rp == -1:
                    continue
                comm = stat_txt[lp + 1 : rp]
                rest = stat_txt[rp + 2 :].split()
                ppid = rest[1] if len(rest) > 1 else None
                if ppid == my_ppid_str and "hpeesofdds" in comm:
                    return True
            except Exception:
                continue
    except Exception:
        pass
    return False
