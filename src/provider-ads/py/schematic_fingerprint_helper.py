def _capture_identity(ws):
    ws_resolved = str(ws.path.resolve())
    ws_path_sha256 = hashlib.sha256(ws_resolved.encode("utf-8")).hexdigest()
    return {
        "workspace_name": str(ws.path.name),
        "workspace_path_sha256": ws_path_sha256,
        "process_pid": int(os.getpid()),
        "process_host": str(socket.gethostname()),
    }

def _inst_connections(inst):
    if not hasattr(inst, "inst_terms"):
        return None
    conns = []
    for it in inst.inst_terms:
        tlabel = f"#{it.term_number}" if bool(getattr(it, "is_numbered", False)) else str(getattr(it, "term_name", ""))
        net_obj = getattr(it, "net", None)
        nname = str(getattr(net_obj, "name", None)) if net_obj is not None else None
        conns.append([tlabel, nname])
    conns.sort(key=lambda item: (item[0], "" if item[1] is None else item[1]))
    return conns

def _inst_identity(inst):
    conns = _inst_connections(inst)
    return {
        "master": f"{getattr(inst, 'library_name', '')}:{getattr(inst, 'cell_name', '')}:{getattr(inst, 'view_name', '')}",
        "is_var": bool(getattr(inst, "is_var_instance", False)),
        "is_deactivated": bool(getattr(inst, "is_deactivated", False)),
        "origin": str(getattr(inst, "origin", "")),
        "angle": str(getattr(inst, "angle", "")),
        "mirror": str(getattr(inst, "mirror", "")),
        "connections": conns,
    }

def _compute_schematic_fingerprint(dsn, modified_flag):
    MAX_INST = 2000
    MAX_NETS = 5000
    MAX_TERMS = 1000
    MAX_SHAPES = 10000
    MAX_PARAMS = 200
    try:
        instances = list(dsn.instances)
        if len(instances) > MAX_INST:
            return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "instance_limit_exceeded"}
        nets = list(dsn.nets)
        if len(nets) > MAX_NETS:
            return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "net_limit_exceeded"}

        has_terms = hasattr(dsn, "terms")
        terms_raw = list(dsn.terms) if has_terms else []
        if len(terms_raw) > MAX_TERMS:
            return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "term_limit_exceeded"}

        terms_canon = []
        for t in terms_raw:
            tnet = getattr(t, "net", None)
            terms_canon.append([
                str(getattr(t, "name", "")),
                getattr(t, "number", None),
                str(getattr(t, "term_type", "")),
                str(getattr(tnet, "name", None)) if tnet is not None else None,
            ])
        terms_canon.sort(key=lambda item: (str(item[1]), item[0]))

        nets_canon = []
        for n in nets:
            nets_canon.append([
                str(getattr(n, "name", "")),
                bool(getattr(n, "is_global", False)),
                bool(getattr(n, "is_global_ground", getattr(n, "is_ground", False))),
            ])
        nets_canon.sort(key=lambda item: item[0])

        has_inst_terms = len(instances) == 0
        inst_canon = []
        inst_identities = {}
        for inst in instances:
            iname = str(getattr(inst, "name", ""))
            ident = _inst_identity(inst)
            if ident["connections"] is not None:
                has_inst_terms = True
            inst_identities[iname] = ident

            params_list = []
            pcoll = getattr(inst, "parameters", None)
            if pcoll is not None:
                if hasattr(pcoll, "keys"):
                    pkeys = [str(k) for k in pcoll.keys()]
                    if len(pkeys) > MAX_PARAMS:
                        return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "param_limit_exceeded"}
                    for pk in sorted(pkeys):
                        po = pcoll.find(pk) if hasattr(pcoll, "find") else pcoll[pk]
                        params_list.append([pk, str(po.value)])
                else:
                    for pidx, po in enumerate(pcoll):
                        if pidx >= MAX_PARAMS:
                            return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "param_limit_exceeded"}
                        params_list.append([str(po.name), str(po.value)])
                    params_list.sort(key=lambda item: item[0])

            vars_list = []
            if ident["is_var"] and hasattr(inst, "vars") and inst.vars is not None:
                vkeys = sorted(str(k) for k in inst.vars.keys())
                if len(vkeys) > MAX_PARAMS:
                    return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "var_limit_exceeded"}
                vars_list = [[vk, str(inst.vars[vk])] for vk in vkeys]

            inst_canon.append({
                "name": iname,
                **ident,
                "params": params_list,
                "vars": vars_list,
            })
        inst_canon.sort(key=lambda item: item["name"])

        shapes_raw = getattr(dsn, "shapes", None)
        has_shapes = shapes_raw is not None
        shapes_canon = []
        if has_shapes:
            for sidx, sh in enumerate(shapes_raw):
                if sidx >= MAX_SHAPES:
                    return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "shape_limit_exceeded"}
                snet = getattr(sh, "net", None)
                sbbox = ""
                try:
                    sbbox = str(getattr(sh, "bbox", ""))
                except Exception:
                    sbbox = ""
                shapes_canon.append([
                    type(sh).__name__,
                    str(getattr(snet, "name", None)) if snet is not None else None,
                    sbbox,
                ])
            shapes_canon.sort(key=lambda item: (item[0], "" if item[1] is None else item[1], item[2]))

        canonical_doc = {
            "lcv": [str(dsn.lib_name), str(dsn.cell_name), str(dsn.view_name)],
            "is_schematic": bool(dsn.is_schematic),
            "modified": bool(modified_flag),
            "terms": terms_canon,
            "nets": nets_canon,
            "instances": inst_canon,
            "shapes": shapes_canon,
        }
        digest = hashlib.sha256(
            json.dumps(canonical_doc, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
        ).hexdigest()
        return {
            "ok": True,
            "fingerprint_sha256": digest,
            "coverage": {
                "algorithm": "sha256-canonical-schematic-v1",
                "scope": "active_schematic_only",
                "incomplete": False,
                "has_terms": has_terms,
                "has_shapes": has_shapes,
                "has_inst_terms": has_inst_terms,
                "counts": {
                    "instances": len(instances),
                    "nets": len(nets),
                    "terms": len(terms_raw),
                    "shapes": len(shapes_canon),
                },
            },
            "inst_identities": inst_identities,
            "instance_count": len(instances),
            "net_count": len(nets),
        }
    except Exception as exc:
        return {
            "ok": False,
            "reason_code": "state_fingerprint_incomplete",
            "detail": str(exc),
        }
