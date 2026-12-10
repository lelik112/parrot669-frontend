import argparse, collections, hashlib, json, os, pathlib, re
MAX_LIST=32*1024*1024
MAX_EVENTS=256*1024
SEALED="273f07ff5453011e6d233c03091367b516a4a98a4f7a7e3a41d8394f12d1ec0b"
PROFILES=("chromium-desktop","webkit-desktop","mobile-emulation")
OUTCOMES=("passed","failed","timedOut","skipped","interrupted")
FINAL=("passed","failed","timedout","interrupted")

def load_inventory(raw,profile,count=141,seal=SEALED):
    if not 0<len(raw)<=MAX_LIST: raise ValueError("invalid inventory size")
    d=json.loads(raw)
    if d.get("errors"): raise ValueError("inventory has runner errors")
    rows={}; keys=set()
    def walk(s, parents):
        for sp in s.get("specs",[]):
            k=(sp["file"],tuple(parents[1:]+([s["title"]] if parents else [])+[sp["title"]]))
            id=sp["id"]
            if not isinstance(id,str) or not 1<=len(id.encode())<=128 or id in rows or k in keys:
                raise ValueError("invalid or duplicate identity")
            if len(sp["tests"])!=1 or sp["tests"][0]["projectName"]!=profile:
                raise ValueError("wrong project")
            keys.add(k)
            skip=profile=="mobile-emulation" and k[0]=="home-visual.spec.cjs" and bool(re.fullmatch(r"Home (?:capture (?:ru|en|es|ca) (?:1440|390|320)|keyboard and interrupted form (?:ru|en|es|ca))",k[1][-1]))
            rows[id]=(k,"skipped" if skip else "passed")
        for child in s.get("suites",[]):walk(child,parents+[s["title"]])
    for s in d["suites"]:walk(s,[])
    canonical="\n".join(sorted(json.dumps(k,ensure_ascii=False,separators=(",",":")) for k in keys))+"\n"
    if count is not None:
        if len(rows)!=count or hashlib.sha256(canonical.encode()).hexdigest()!=seal:
            raise ValueError("unexpected inventory identities")
    else:
        protected = {("host-period-editor.spec.cjs",f"workspace disclosure/editor geometry {w}/{l}")
                     for w in (320,390,1280) for l in ("en","ru")}
        actual = {(file.rsplit("/",1)[-1],titles[-1]) for file,titles in keys}
        if not protected <= actual or not 1<=len(rows)<=1000:
            raise ValueError("required Host tests missing or unreasonable inventory")
    if sum(expected=="skipped" for _,expected in rows.values())!=(16 if profile=="mobile-emulation" else 0):
        raise ValueError("unexpected expected-skip set")
    return rows

def summarize(rows,raw,size,rc,profile):
    faults=set(); counts=collections.Counter(); seen=set(); unexpected=[]; failure_locations={}; failed_ids=set()
    begun=False; ended=False; final=None
    if not size: faults.add("report_empty")
    elif size>MAX_EVENTS: faults.add("report_oversized")
    else:
        *lines,tail=raw.split(b"\n")
        if tail: faults.add("truncated_record")
        for line in lines:
            try: e=json.loads(line)
            except (ValueError,UnicodeError):
                faults.add("invalid_record");continue
            if not isinstance(e,list) or not e:
                faults.add("invalid_record");continue
            if ended: faults.add("event_after_end");continue
            if len(e)==2 and e[0]=="begin":
                if begun: faults.add("duplicate_begin");continue
                begun=True
                ids=e[1]
                if not isinstance(ids,list) or any(not isinstance(id,str) for id in ids) or len(ids)!=len(rows) or set(ids)!=rows.keys():
                    faults.add("begin_inventory_mismatch")
            elif len(e)==4 and e[0]=="test":
                _,id,status,retry=e
                if not begun or not isinstance(id,str) or id not in rows or id in seen or status not in OUTCOMES or type(retry) is not int or retry!=0:
                    faults.add("invalid_or_duplicate_test");continue
                seen.add(id);counts[status]+=1
                if status in ('failed','timedOut'): failed_ids.add(id)
                k,expected=rows[id]
                if status!=expected: unexpected.append([k,status,expected])
            elif len(e)==3 and e[0]=="failure-location":
                _,id,number=e
                if not isinstance(id,str) or id not in failed_ids or id in failure_locations or (number is not None and (type(number) is not int or not 1<=number<=100000)):
                    faults.add("invalid_failure_location")
                else: failure_locations[id]=number
            elif e==["error"]:faults.add("runner_error")
            elif len(e)==2 and e[0]=="end" and e[1] in FINAL:ended=True;final=e[1]
            else:faults.add("invalid_record")
    missing=len(rows)-len(seen)
    for condition,kind in [(not begun,"no_begin"),(not ended,"no_end"),(final!="passed","runner_not_passed"),(rc!=0,"nonzero_process_exit"),(bool(missing),"missing_tests"),(bool(unexpected),"unexpected_outcomes")]:
        if condition:faults.add(kind)
    return dict(profile=profile,rc=rc,bytes=size,listed=len(rows),reported=len(seen),counts=counts,missing=missing,unexpected_count=len(unexpected),unexpected=unexpected[:20],failure_locations=[[rows[i][0],n] for i,n in list(failure_locations.items())[:20]],final=final,faults=sorted(faults),ok=not faults)

def observed_without_inventory(raw,size,rc,profile):
    counts=collections.Counter(); seen=set(); begin_count=0; ends=[]; runner_errors=0; bad=0
    truncated=False
    if 0<size<=MAX_EVENTS:
        *lines,tail=raw.split(b"\n")
        truncated=bool(tail)
        for line in lines:
            try: e=json.loads(line)
            except (ValueError,UnicodeError):
                bad+=1;continue
            if isinstance(e,list) and len(e)==2 and e[0]=="begin" and isinstance(e[1],list):
                begin_count+=1
            elif isinstance(e,list) and len(e)==2 and e[0]=="end" and e[1] in FINAL:
                ends.append(e[1])
            elif e==["error"]:runner_errors+=1
            elif isinstance(e,list) and len(e)==4 and e[0]=="test":
                _,id,status,retry=e
                if isinstance(id,str) and 1<=len(id)<=128 and status in OUTCOMES and type(retry) is int and retry==0 and id not in seen:
                    seen.add(id);counts[status]+=1
                else:bad+=1
            else:bad+=1
    return dict(profile=profile,rc=rc,bytes=size,inventory_verified=False,qualified=False,
                begin_present=bool(begin_count),end_present=bool(ends),
                observed_statuses=counts,observed_unique_tests=len(seen),runner_error_events=runner_errors,
                final_observed=ends[-1] if ends else None,malformed_or_duplicate_records=bad,
                truncated_record=truncated,oversized=size>MAX_EVENTS,ok=False)

def read_bounded(p,limit):
    with p.open("rb") as f:return f.read(limit+1)

def main():
    p=argparse.ArgumentParser()
    p.add_argument("stage",choices=["inventory","result"]);p.add_argument("profile",choices=PROFILES)
    p.add_argument("inventory",type=pathlib.Path);p.add_argument("events",type=pathlib.Path,nargs="?");p.add_argument("rc",type=int,nargs="?")
    a=p.parse_args()
    mode=os.environ.get("CI_SCOPE","strict")
    if mode not in ("strict","ordinary"): p.error("unknown CI scope")
    count=141 if mode=="strict" else None
    if a.stage=="inventory":
        rows=load_inventory(read_bounded(a.inventory,MAX_LIST),a.profile,count=count)
        print(f"{a.profile}: {len(rows)} verified identities listed");return 0
    if a.events is None or a.rc is None: p.error("result requires events and process exit")
    try:
        size=a.events.stat().st_size
        raw=read_bounded(a.events,MAX_EVENTS) if size<=MAX_EVENTS else b""
        size=max(size,len(raw))
    except FileNotFoundError:raw=b"";size=0
    try: rows=load_inventory(read_bounded(a.inventory,MAX_LIST),a.profile,count=count)
    except (OSError,ValueError,KeyError,TypeError,IndexError,AttributeError):
        print(json.dumps(observed_without_inventory(raw,size,a.rc,a.profile)))
        return 2
    result=summarize(rows,raw,size,a.rc,a.profile)
    print(json.dumps(result,ensure_ascii=False))
    return 0 if result["ok"] else 1

if __name__=="__main__": raise SystemExit(main())
