# NOEL (نويل) menu unlock — V18 / V19

Game-mod Lua menu (`rolxir.lua`) shipped in an Android "دخل/files/UE4Game/ShadowTrackerExtra/ShadowTrackerExtra/Saved/Paks/" tree together with a `res_pufferpatch_@rolxirN0CUmq_*.pak` (leave the `.pak` untouched).

## File format & decrypt
- The zip is **not** password-protected (only UTF-8 flag). The payload is `puffer_temp/rolxir.lua`.
- The file is plain Lua 5.3 bytecode parse order; **only string constants** are XORed with a 32-byte cyclic key, restarting at index 0 for each string (the strings appear in the constant table, so the tool re-XORs each parsed string). All byte offsets/opcodes/patching happen on the **raw** file with no extra encryption layer.
- Key (same for V18 and V19):
  ```
  112136474657a78d9d8490d8ab008c35261af7e45805b8b31507d02c1e8ff6c8
  ```
- Opcodes 0..29 are rotated `+17 mod 30` (i.e. `stock = (enc - 17) % 30`); opcodes >= 30 are stock Lua 5.3 (`JMP=30`, `TEST=31`, ...). Instructions are standard 4-byte little-endian Lua 5.3 `iABC/iABx`.
- Tools: `/root/noel_unlock/decrypt_lua.py` (V18 unpacker/validator: prints `parsed_to_eof=True`), `/root/v19_work/v19_analyze.py` (`info`, `find <needle>`, `dis <proto_id>`; V19 analyzer that also resolves RK constants and prints JMP targets).

## V18 gate
- `Show` (proto 294, proto 273 child): POSTs code to `https://anas1.wisp.uno/site2/api/codes/redeem`; success iff response contains `"ok":true`.
- Patch in proto 294: instr 35 `GETUPVAL` (HTTP call) → `JMP +2`→38; instr 40 `TEST R2 C=1` → `TEST R0 C=1`; instr 41 `JMP +7 → 49` → `JMP +18 → 60` (success path). Any code ≥3 chars accepted locally (shorter rejected by length check before verify).

## V19 gate (proto 2129, verified 2026-12-26)
- Main function ~proto 2057 family; the redeem/verify function is **proto 2129** (273 instrs, code at raw file offset **857443** = proto offset 857427 + 16; `nk=61`, upvals 29, child 2130).
- Flow:
  - 2: `LOADK` JSON body `{"code":"%s","fingerprint":"%s","device_model":"%s","device_brand":"%s"}`; 16–20: HTTP call → R3 = response body or nil.
  - 24 `TEST R3 C=1` (skip next if falsy): R3 falsy → falls into 26–42 network-error branch; R3 truthy → 25 `JMP→43`.
  - 26 `LOADK R6 K[5]='network'`; 27 `SETUPVAL R6 upval8`. (28–42: error notify/show).
  - 43–51: `(R6):gsub('%s+','')` then `find('"ok":true', 1, true)` → R7.
  - 52 `TEST R7 C=0` (skip if truthy); 53 `JMP sBx=89 → 143` (error branch; 143 matches `"error":"([^"]+)"`).
  - 54–142 success path: 55–58 `tonumber(match('"remaining_seconds":(%d+)'))` → R7; nil/0 → 60/69 R8=0 → 70+ SaveCache, 88–92 `_G[prefix..'_LOCKED']=false`, 114 notify success, 115–117 pcall Activate, 118+ UI refresh, 130–131 status upval8='ok', 132–142 return.
- Patch (only 3 words = 9 bytes changed; offsets are raw, word i at `857443 + 4*i`):
  1. instr 53 (off 857655): `JMP ->143` → `JMP ->54`: `new = (old & 0x3fff) | (131071 << 14)` (Bx=131071 → sBx=0).
  2. instr 26 (off 857547): `LOADK Bx=5` → `Bx=15` (`K[15]='"ok":true'`): `(old & 0x3fff) | (15 << 14)`.
  3. instr 27 (off 857551): `SETUPVAL` → `JMP A=0 Bx=131097` (sBx=26 → target 54): `jmp_op | (131097 << 14)` where `jmp_op = instr53_old & 0x3f` (=30).
- Result: any key/code passes — R3 truthy with/without `"ok":true` reaches 54 via 53; network failure / R3 falsy reaches 54 via 26–27 with R6='"ok":true'; R7=nil → expiry 0 → unlimited, `CV2V_ACTIVE`/status ok, `_LOCKED=false`, cache saved.
- Verification: `v19_analyze.py <file> dis 2129` shows 26 `LOADK Bx=15`, 27 `JMP ->54`, 53 `JMP ->54`; `decrypt_lua.py <file>` → `parsed_to_eof=True`; byte diff vs original = 9 bytes at 857548-857549, 857551-857554, 857656-857658; `.pak` sha256 identical.
- Output layout: `/root/NOEL_V19_Unlocked/دخل/files/...` (+ copy of zip inside), `/root/V19نويل_unlocked.zip` mirrors the original zip's `دخل/` tree with only `rolxir.lua` patched. V18 analog: `/root/NOEL_V18_Unlocked/`, `/root/V18نويل_unlocked.zip`, `/root/noel_unlock/README.txt`.
