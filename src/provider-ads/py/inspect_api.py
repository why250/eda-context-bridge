def _edactx_inspect_api():
    import importlib
    import inspect
    import json
    import re
    import sys

    cfg = json.loads("__EDACTX_ARGS_JSON__")

    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    mod_re = re.compile(r"^keysight\.ads(?:\.[A-Za-z][A-Za-z0-9_]*)*$")
    sym_re = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$")

    def _is_ads_module_name(name):
        return isinstance(name, str) and (name == "keysight.ads" or name.startswith("keysight.ads."))

    def _is_allowed_origin(obj):
        if inspect.ismodule(obj):
            return _is_ads_module_name(getattr(obj, "__name__", ""))
        if isinstance(obj, (staticmethod, classmethod)):
            func = getattr(obj, "__func__", None)
            if func is None:
                return False
            omod = getattr(func, "__module__", None)
            return True if not omod else _is_ads_module_name(omod)
        if isinstance(obj, property):
            fget = getattr(obj, "fget", None)
            if fget is None:
                return True
            omod = getattr(fget, "__module__", None)
            return True if not omod else _is_ads_module_name(omod)
        if inspect.isclass(obj) or inspect.isroutine(obj) or callable(obj):
            omod = getattr(obj, "__module__", None)
            if isinstance(omod, str) and omod:
                return _is_ads_module_name(omod)
            ocls = getattr(obj, "__objclass__", None)
            if ocls is not None:
                cmod = getattr(ocls, "__module__", None)
                if isinstance(cmod, str) and cmod:
                    return _is_ads_module_name(cmod)
            return True
        tmod = getattr(type(obj), "__module__", None)
        if tmod in ("builtins", "enum"):
            return True
        return _is_ads_module_name(tmod)

    def _is_traversable(obj):
        if inspect.ismodule(obj) or inspect.isclass(obj):
            return True
        tmod = getattr(type(obj), "__module__", None)
        return _is_ads_module_name(tmod)

    def _classify(obj):
        if inspect.ismodule(obj):
            return "module"
        if inspect.isclass(obj):
            return "class"
        if isinstance(obj, staticmethod):
            return "staticmethod"
        if isinstance(obj, classmethod):
            return "classmethod"
        if isinstance(obj, property):
            return "property"
        if inspect.isroutine(obj):
            return "function"
        if callable(obj):
            return "callable"
        return "attribute"

    def _safe_signature(obj):
        if inspect.ismodule(obj) or isinstance(obj, property):
            return None
        target = obj.__func__ if isinstance(obj, (staticmethod, classmethod)) else obj
        if not (inspect.isclass(target) or callable(target)):
            return None
        try:
            return str(inspect.signature(target))
        except (ValueError, TypeError):
            return None

    def _safe_doc(obj, max_chars):
        if max_chars <= 0:
            return "", False
        try:
            if isinstance(obj, (staticmethod, classmethod)):
                doc = inspect.getdoc(obj.__func__)
            elif isinstance(obj, property):
                doc = inspect.getdoc(obj) or (inspect.getdoc(obj.fget) if obj.fget is not None else None)
            else:
                doc = inspect.getdoc(obj)
        except Exception:
            doc = None
        if not doc:
            return "", False
        if len(doc) > max_chars:
            return doc[:max_chars], True
        return doc, False

    def _doc_summary(obj, max_chars=160):
        doc, _ = _safe_doc(obj, max_chars * 2)
        if not doc:
            return ""
        first_line = ""
        for line in doc.splitlines():
            stripped = line.strip()
            if stripped:
                first_line = stripped
                break
        if len(first_line) > max_chars:
            return first_line[:max_chars - 1] + "…"
        return first_line

    mod_name = str(cfg.get("module") or "").strip()
    if not mod_name or len(mod_name) > 160 or mod_name.count(".") > 7 or not mod_re.match(mod_name):
        _emit({
            "ok": False,
            "readonly": True,
            "reason_code": "invalid_module_allowlist",
            "module": mod_name,
            "error": "Only public keysight.ads.* module paths are allowlisted for API introspection.",
        })
        return

    raw_sym = cfg.get("symbol")
    sym_path = str(raw_sym).strip() if raw_sym is not None else ""
    if sym_path:
        sym_parts = sym_path.split(".")
        if len(sym_path) > 160 or len(sym_parts) > 6 or not sym_re.match(sym_path):
            _emit({
                "ok": False,
                "readonly": True,
                "reason_code": "invalid_symbol_path",
                "module": mod_name,
                "symbol": sym_path,
                "error": "Symbol path must be a dotted public identifier (no private/dunder segments, max depth 6).",
            })
            return
    else:
        sym_parts = []

    try:
        mod = importlib.import_module(mod_name)
    except Exception as exc:
        _emit({
            "ok": False,
            "readonly": True,
            "reason_code": "module_not_found",
            "module": mod_name,
            "error": f"{type(exc).__name__}: {exc}",
        })
        return

    if not _is_ads_module_name(getattr(mod, "__name__", "")):
        _emit({
            "ok": False,
            "readonly": True,
            "reason_code": "symbol_outside_allowlist",
            "module": mod_name,
            "error": "Imported module resolved outside keysight.ads.* allowlist.",
        })
        return

    cur = mod
    qual_parts = [mod_name]
    for idx, part in enumerate(sym_parts):
        try:
            nxt = inspect.getattr_static(cur, part)
        except AttributeError:
            if inspect.ismodule(cur):
                sub_key = f"{getattr(cur, '__name__', '')}.{part}"
                nxt = sys.modules.get(sub_key)
                if nxt is None:
                    _emit({
                        "ok": False,
                        "readonly": True,
                        "reason_code": "symbol_not_found",
                        "module": mod_name,
                        "symbol": sym_path,
                        "missing_segment": part,
                    })
                    return
            else:
                _emit({
                    "ok": False,
                    "readonly": True,
                    "reason_code": "symbol_not_found",
                    "module": mod_name,
                    "symbol": sym_path,
                    "missing_segment": part,
                })
                return

        if not _is_allowed_origin(nxt):
            _emit({
                "ok": False,
                "readonly": True,
                "reason_code": "symbol_outside_allowlist",
                "module": mod_name,
                "symbol": sym_path,
                "blocked_segment": part,
                "error": "Resolved symbol belongs outside keysight.ads.* allowlist.",
            })
            return

        if idx < len(sym_parts) - 1 and not _is_traversable(nxt):
            _emit({
                "ok": False,
                "readonly": True,
                "reason_code": "symbol_outside_allowlist",
                "module": mod_name,
                "symbol": sym_path,
                "blocked_segment": part,
                "error": "Cannot traverse through non-keysight.ads leaf value.",
            })
            return

        cur = nxt
        qual_parts.append(part)

    max_members = max(1, min(200, int(cfg.get("max_members", 50))))
    max_doc_chars = max(0, min(4000, int(cfg.get("max_doc_chars", 1200))))
    include_signatures = bool(cfg.get("include_signatures", True))
    raw_filter = cfg.get("filter")
    filter_text = str(raw_filter).strip().lower() if raw_filter is not None else ""

    target_kind = _classify(cur)
    target_sig = _safe_signature(cur)
    target_doc, doc_truncated = _safe_doc(cur, max_doc_chars)

    members = []
    total_public = 0
    matched_count = 0
    members_truncated = False

    if _is_traversable(cur):
        try:
            raw_names = sorted(n for n in dir(cur) if isinstance(n, str) and n and not n.startswith("_"))
        except Exception:
            raw_names = []

        for m_name in raw_names:
            try:
                m_obj = inspect.getattr_static(cur, m_name)
            except AttributeError:
                continue
            if not _is_allowed_origin(m_obj):
                continue
            total_public += 1
            if filter_text and filter_text not in m_name.lower():
                continue
            matched_count += 1
            if len(members) >= max_members:
                members_truncated = True
                continue
            members.append({
                "name": m_name,
                "kind": _classify(m_obj),
                "signature": _safe_signature(m_obj) if include_signatures else None,
                "doc_summary": _doc_summary(m_obj),
            })

    _emit({
        "ok": True,
        "readonly": True,
        "module": mod_name,
        "symbol": sym_path or None,
        "qualname": ".".join(qual_parts),
        "kind": target_kind,
        "signature": target_sig,
        "doc": target_doc,
        "doc_truncated": doc_truncated,
        "filter": filter_text or None,
        "members": members,
        "member_count_total": total_public,
        "member_count_matched": matched_count,
        "members_truncated": members_truncated,
    })


try:
    _edactx_inspect_api()
finally:
    del _edactx_inspect_api
