# LIVE Runbook — ขั้นตอนก่อนและหลังเปิด `BINANCE_LIVE` (เงินจริง)

เอกสารนี้คือขั้นตอนเปลี่ยนบอทจาก `BINANCE_TESTNET` ไปเป็น `BINANCE_LIVE`

- **ตอนนี้ยังไม่เปิด LIVE**
- การเปิด LIVE เป็นการตัดสินใจของเจ้าของเท่านั้น
- ทุกขั้นต้องทำบน VPS ตาม [`DEPLOY-VPS-TH.md`](../DEPLOY-VPS-TH.md)
- **ไม่มี secret ในเอกสารนี้ และห้ามใส่ secret ลงไป**

> สัญลักษณ์
> - `[R]` = อ้างเอกสาร Binance หรือเอกสารภายนอก ต้องตรวจกับเอกสารฉบับปัจจุบันก่อนทำ
> - `⏳ pending` = ต้องรอโค้ดที่ยังไม่ได้ทำ
> - `reviews#N` = เลข issue ใน review tracker ส่วนตัวของโปรเจกต์

---

## 0. เงื่อนไขก่อนเริ่ม (ต้องครบทุกข้อ)

1. **Gate A ใน [`FORWARD_TEST.md`](../FORWARD_TEST.md) §8 ผ่านครบ**
   - soak E1–E7 + สะอาด 3 วันบน SHA ที่จะใช้จริง
   - รีวิวทั้งระบบผ่าน
   - รายการก่อน LIVE ใน reviews#40 กลุ่ม (a) ปิดครบ
   - มี mainnet twin / evaluator / version stamp แล้ว (reviews#46, #47, #48)
2. **⏳ pending reviews#53:** ต้องมีขั้นตอนตั้งยอด "พอร์ตบอท" ในแอปให้ตรงกับ USDT จริงใน sub-account
   - ตอนนี้ยังไม่มีวิธีที่ปลอดภัย: รีเซ็ตบัญชีถูกปิดในโหมด exchange และ**ห้ามใช้ปุ่มเติมเงิน/โอนจำลอง**
   - **ยังไม่มีข้อนี้ = ห้ามเปิด LIVE**
3. **มีในโค้ดแล้ว (`BINANCE_LIVE` pre-arm checks, reviews#51 / #92):**
   - เพดานมูลค่าต่อคำสั่ง `LIVE_MAX_ORDER_NOTIONAL_USD` (หน่วย **USD > 0**; หากไม่ตั้งหรือผิดรูปแบบจะปฏิเสธ `BUY` ทุกไม้แบบ fail-safe)
   - การตรวจสิทธิ์ API key อัตโนมัติผ่าน `GET /sapi/v1/account/apiRestrictions` (PR #35 / reviews#92):
     - **Fail-closed (ต้องส่งค่าและปลอดภัย มิฉะนั้นปฏิเสธ `BUY`):** `enableWithdrawals !== false`, `ipRestrict !== true`, `enableInternalTransfer !== false`, `permitsUniversalTransfer !== false`
     - **Defense-in-depth (ปฏิเสธเมื่อเป็น `true`):** `enableMargin`, `enableFutures`, `enableVanillaOptions`, `enablePortfolioMarginTrading`
   - การตรวจ clock skew ผ่าน `/api/v3/time` (เกิน `±1000 ms` จะปฏิเสธ `BUY`)
   - ข้อนี้เป็นส่วนหนึ่งของ Gate A (ข้อ 1) ไม่มีทางยกเว้น; ขั้นตอนมือในหัวข้อ 2–4 ต้องทำทุกครั้ง**เพิ่มจาก**โค้ด ใช้แทนโค้ดไม่ได้
   - PR #34 (reviews#62) และ PR #35 (reviews#92) merge เข้า `main` แล้ว (`e3e9195`, `5a96426`); ก่อนเปิด LIVE ให้ตรวจว่า image ที่ deploy (`BTC_IMAGE_TAG`) สร้างจาก commit ที่มีสองตัวนี้
4. **ทุนที่ใช้:** เงินที่ยอมเสียได้ทั้งก้อนเท่านั้น
   - ที่ทุนเล็ก กำไรที่คาดหวังต่ำกว่าค่า VPS (README หัวข้อ *What to Expect*)
   - LIVE ช่วงแรกคือการพิสูจน์ execution ไม่ใช่รายได้

---

## 1. Sub-account เฉพาะบอท

1. ใน Binance สร้าง **sub-account** สำหรับบอทนี้โดยเฉพาะ
   - ตรวจเงื่อนไขการเปิด sub-account ของบัญชีตัวเองใน Binance [R]
   - ถ้าเปิดไม่ได้ **ให้หยุดและตัดสินใจร่วมกับ reviewer ก่อน** อย่าใช้บัญชีหลักที่มีเงินส่วนตัวปนอยู่
2. โอนเข้าเฉพาะ **USDT ที่เป็นทุนบอท**
   - ยอด "ตู้เซฟ" ในแอปไม่ต้องโอนเข้า เพราะเป็นแค่ตัวเลขในสมุดบัญชี (หัวข้อ 9)
   - **ไม่ถือ BTC ส่วนตัว และไม่ถือเหรียญอื่น**ใน sub-account นี้
   - แม้แอปมีเพดาน `LIVE_MAX_ORDER_NOTIONAL_USD` แล้ว การจำกัดเงินใน sub-account ช่วยเป็นเกราะป้องกันเพิ่มอีกชั้น
3. **ห้ามซื้อขายด้วยมือใน sub-account นี้** และห้ามเปิดไม้ MANUAL ในโหมด LIVE
   - ระบบบล็อก `POST /api/trading/positions` (เปิดไม้ `MANUAL`) แบบตายตัวในโหมด `BINANCE_LIVE` ด้วย HTTP 409 (`ConflictException`) โดยไม่มี env เปิดยกเว้น (PR #34 / reviews#62); การปิดไม้, Kill Switch, SL/SELL และ reconcile ยังทำงานตามปกติ
   - ระบบกระทบยอด (reconcile) ถือว่า BTC ที่เกิน `EXCHANGE_BASELINE_BTC` เป็นของไม้บอท
   - ถ้าซื้อมือใน Binance UI เพิ่ม ยอดจะไม่ตรงและ Circuit Breaker จะล็อก
4. อย่าเปิดใช้ "จ่ายค่าธรรมเนียมด้วย BNB" จนกว่าวิธีบันทึกค่าธรรมเนียมใน reviews#52 จะสรุป

---

## 2. API key: Spot อย่างเดียว ปิดถอน ล็อก IP

สร้าง key **ใน sub-account** (ไม่ใช่บัญชีหลัก) [R]

| ตั้งค่า | ต้องเป็น |
| :--- | :--- |
| ชนิด key | แบบ HMAC (System generated) เพราะแอป sign ด้วย HMAC-SHA256 [R] |
| Enable Reading | เปิด |
| Enable Spot & Margin Trading | เปิด (ต้องใช้สำหรับ Spot) โดย**ไม่เปิดใช้ margin account** ใน sub-account |
| Enable Withdrawals | **ปิด** |
| Enable Futures / Margin Loan / Universal Transfer / Internal Transfer / Options | **ปิดทั้งหมด** |
| IP access restriction | **Restrict to trusted IPs** ใส่เฉพาะ IP public ของ VPS |

หา IP ขาออกของ VPS
```bash
curl -4 -s https://checkip.amazonaws.com      # IPv4
curl -6 -s https://checkip.amazonaws.com      # ถ้ามีผล แปลว่า VPS มี IPv6 ขาออกด้วย
```
ถ้า VPS มี IPv6 ให้ตรวจว่า Binance เห็นการเรียกจากแอปเป็น IP ไหน แล้วใส่ IP ที่ใช้จริงใน whitelist [R] ข้อ 7 จะยืนยันเส้นทางของแอปเองอีกชั้น

- **เก็บ secret ไว้ในที่ปลอดภัย** (password manager)
- ห้ามวางใน chat, ห้ามวางใน issue, ห้าม commit
- หมุน key ใหม่ทุก ~90 วัน หรือทันทีที่สงสัยว่ารั่ว

---

## 3. ตรวจสิทธิ์ key จริงจากเครื่อง VPS

ใช้ endpoint `GET /sapi/v1/account/apiRestrictions` [R: Binance Wallet API] ซึ่งต้อง sign

- **ห้ามใช้ `curl` ที่พิมพ์ secret ลงไปในคำสั่ง** (จะติดอยู่ใน shell history)
- สคริปต์ด้านล่างถาม key/secret แบบไม่แสดงบนจอ และไม่บันทึกลงไฟล์
- **ต้องรันบน VPS** เพราะ key ล็อก IP ไว้

```bash
python3 - <<'EOF'
import getpass, hashlib, hmac, json, time, urllib.parse, urllib.request
key = getpass.getpass("LIVE API key: ").strip()
secret = getpass.getpass("LIVE API secret: ").strip()
BASE = "https://api.binance.com"

def signed(path):
    q = urllib.parse.urlencode({"timestamp": int(time.time() * 1000), "recvWindow": 5000})
    sig = hmac.new(secret.encode(), q.encode(), hashlib.sha256).hexdigest()
    req = urllib.request.Request(f"{BASE}{path}?{q}&signature={sig}", headers={"X-MBX-APIKEY": key})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)

r = signed("/sapi/v1/account/apiRestrictions")
want = {  # [R] field names per Binance docs at time of writing; check the current docs
    "ipRestrict": True, "enableReading": True, "enableSpotAndMarginTrading": True,
    "enableWithdrawals": False, "enableInternalTransfer": False, "permitsUniversalTransfer": False,
    "enableMargin": False, "enableFutures": False, "enableVanillaOptions": False,
    "enablePortfolioMarginTrading": False,
}
ok = True
for k, v in want.items():
    got = r.get(k, "<missing>")
    ok = ok and got == v
    print(("OK  " if got == v else "BAD ") + f"{k} = {got} (want {v})")
acct = signed("/api/v3/account")
print("non-zero balances:", [(b["asset"], b["free"], b["locked"]) for b in acct.get("balances", [])
                             if float(b["free"]) or float(b["locked"])])
print("RESULT:", "PASS" if ok else "FAIL")
EOF
```

**ต้องได้ `RESULT: PASS` และยอดที่ไม่เป็นศูนย์ต้องมีแค่ USDT ทุนบอท**

- ถ้ามี field ไหนขึ้น `<missing>` ให้เทียบชื่อ field กับเอกสาร Binance ปัจจุบัน [R]
- ถ้าได้ error เรื่อง IP หรือ signature ให้กลับไปตรวจข้อ 2

แอปตรวจข้อนี้เองใน `BINANCE_LIVE` pre-arm checks (ตอนบูตและตรวจซ้ำตามรอบ TTL) และปฏิเสธ `BUY` หากสิทธิ์ไม่ปลอดภัย: fail-closed สำหรับ `enableWithdrawals`, `ipRestrict`, `enableInternalTransfer`, `permitsUniversalTransfer` (ต้องส่งค่าครบและปลอดภัย) และ defense-in-depth สำหรับ `enableMargin`, `enableFutures`, `enableVanillaOptions`, `enablePortfolioMarginTrading` (ปฏิเสธเมื่อเป็น `true`) (reviews#51 / PR #35 reviews#92) — การรันสคริปต์ด้านบนยังคงต้องทำเพิ่มด้วยมือทุกครั้งก่อน arm

---

## 4. ตรวจนาฬิกา

```bash
timedatectl          # ต้องเป็น "System clock synchronized: yes"
```
แล้วรันสคริปต์เทียบเวลา Binance ใน `DEPLOY-VPS-TH.md` ขั้น 1.7 ต้องต่างกันไม่เกิน ±500 ms

Binance ปฏิเสธคำสั่งที่ timestamp ล้ำหน้าเวลา server หรือเก่ากว่า `recvWindow` [R] (แอปตั้ง `recvWindow` ไว้ 5000 ms) ถ้านาฬิกาเพี้ยน บอทจะส่งคำสั่งใหม่ไม่ได้ แต่ SL ที่วางบน Binance แล้วยังทำงาน

---

## 5. ค่าใน `.env.prod` สำหรับ LIVE

> **หัวข้อนี้ใช้อ่านเตรียมไว้เท่านั้น ห้ามแก้ `.env.prod` จนกว่าจะถึงหัวข้อ 6 ขั้นที่ 5** เพราะบอทที่รันอยู่จะอ่านค่าใหม่ทันทีที่ restart ด้วยเหตุผลใดก็ตาม

```dotenv
EXECUTION_MODE=BINANCE_LIVE
# ต้องใส่เอง เพราะค่า default ใน compose คือ testnet
BINANCE_BASE_URL=https://api.binance.com
BINANCE_API_KEY=<live key>
BINANCE_API_SECRET=<live secret>
BINANCE_LIVE_ARMED=true
EXCHANGE_BASELINE_BTC=0
SPOT_ORDER_TYPE=LIMIT_IOC
MAX_SLIPPAGE_BPS=35
# ค่า default ใน compose และโค้ดคือ 250 bps (2.50% ต่ำกว่า stopPrice)
SL_LIMIT_BUFFER_BPS=250
# ต้องตั้งค่าเป็นตัวเลข USD > 0; ถ้าเว้นว่างหรือผิดรูปแบบ pre-arm จะปฏิเสธ LIVE BUY ทุกไม้ (fail-safe)
LIVE_MAX_ORDER_NOTIONAL_USD=
```

- **`LIVE_MAX_ORDER_NOTIONAL_USD`:** เพดานมูลค่าคำสั่งซื้อ `BUY` ต่อไม้ในโหมด `BINANCE_LIVE` (หน่วย **USD > 0**, ส่งผ่าน `docker-compose.prod.yml`)
  - ถ้าไม่ตั้งค่าหรือตั้งผิดรูปแบบ pre-arm จะไม่ผ่านและปฏิเสธ `BUY` ทุกไม้ (fail-safe; ไม่กระทบ `SELL`/SL)
- **`SL_LIMIT_BUFFER_BPS`:** ระยะห่าง limit price ของ `STOP_LOSS_LIMIT` ต่ำกว่า `stopPrice` (default `250` bps = `2.50%` ใน `docker-compose.prod.yml` และโค้ด; ค่าที่ไม่ถูกต้องจะ fallback เป็น `250`)

- **`BINANCE_BASE_URL`:** compose ตั้งค่า default เป็น `https://testnet.binance.vision`
  - ถ้าไม่ใส่ `https://api.binance.com` เอง แอปจะปฏิเสธทุกคำสั่ง (โหมด LIVE ยอมเฉพาะโฮสต์ `api*.binance.com`)
  - กรณีนี้แอปปลอดภัย แต่บอทใช้งานไม่ได้
- **`BINANCE_LIVE_ARMED`:** ถ้าไม่ใช่ `true` แอปจะปฏิเสธทุกคำสั่ง signed รวมถึงการอ่านยอดและ reconcile
- **`EXCHANGE_BASELINE_BTC`** = จำนวน BTC ในบัญชีที่**ไม่ใช่**ของไม้บอท
  - sub-account ที่เริ่มด้วย 0 BTC → ใส่ `0`
  - ถ้ามี BTC ค้างอยู่ก่อน ให้ใส่จำนวนนั้นพอดี
- ตั้งสิทธิ์ไฟล์ให้ถูก: `chmod 600 .env.prod`

---

## 6. ลำดับการ arm (ทำทีละขั้น ห้ามข้าม)

**ก่อนเริ่ม:**
- ไม่อยู่ในช่วง ±10 นาทีรอบแท่ง 4 ชม. ปิด (เวลาไทย 03/07/11/15/19/23:00)
- เจ้าของว่างดูระบบได้อย่างน้อย 24 ชม. หลัง arm

1. **ฝั่ง testnet ต้องว่าง:** ไม่มีไม้ `OPEN`/`CLOSING` และไม่มีออเดอร์ `PENDING`/`UNKNOWN`
   - ใช้ SQL ใน `DEPLOY-VPS-TH.md` ข้อ 7.1
   - ถ้ามีไม้ TURTLE เปิดอยู่ ให้รอจนปิดตามกฎ
   - ถ้ามีไม้จาก venue อื่นค้าง บอทจะล็อกตัวเองตอนบูตในโหมดใหม่
2. **หยุดการเข้าไม้ใหม่:** กด **🛑 Emergency Kill Switch** แบบ**ไม่ flatten** (หรือ `/kill` ใน LINE)
   - บอทจะถูกปิดและ Circuit Breaker ล็อก
   - กันการเปิดไม้ใหม่ทุกประเภทรวม `MANUAL` เมื่อ Circuit Breaker/Kill Switch ทำงาน (reviews#62) และในโหมด `BINANCE_LIVE` การเปิดไม้ `MANUAL` ถูกบล็อกตายตัวทุกกรณี (PR #34)
   - ไม่มีไม้ จึงไม่มีอะไรถูกขาย
3. **Backup:** `./scripts/backup-db.sh` ต้องจบด้วย exit 0
4. **ตรวจ key** ด้วยสคริปต์ในข้อ 3 ต้องได้ `PASS` และตรวจนาฬิกาตามข้อ 4
5. **เก็บค่า testnet ไว้ใช้ถอยกลับ:** `cp .env.prod .env.prod.testnet && chmod 600 .env.prod.testnet` แล้วแก้ `.env.prod` ตามข้อ 5
6. **เริ่มใหม่ด้วยค่า LIVE:**
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.prod up -d btc-terminal
   ```
7. **ตรวจหลังบูต** (อ่านอย่างเดียว)
   ```bash
   KEY=$(grep '^BTC_API_KEY=' .env.prod | cut -d= -f2-)
   H=http://<tailscale-ip>:3006/api
   # ส่ง header ผ่าน file descriptor เพื่อไม่ให้ key ไปโผล่ใน argv (ps / /proc)
   api() { curl -s -H @<(printf 'X-API-Key: %s\n' "$KEY") "$@"; }
   # ต้องได้ mode=BINANCE_LIVE, baseUrl=https://api.binance.com, configured=true, liveArmed=true
   api $H/trading/execution/status
   # ต้องตรงกับยอดใน Binance UI
   api $H/trading/execution/balance
   # ต้องว่าง
   api $H/trading/execution/open-orders
   # ต้องผ่าน
   api -X POST $H/trading/execution/reconcile
   ```
   - ข้อนี้ยืนยันว่าแอปเรียก Binance ได้จริงจาก IP ที่ whitelist และนาฬิกาตรง
   - ต้องไม่มี LINE แจ้งเตือนเรื่อง cross-venue
8. **ตั้งยอดพอร์ตบอทให้ตรงกับ USDT จริง** ตามขั้นตอนของ reviews#53 (⏳ pending)
   - จดยอด USDT เริ่มต้น, ยอดพอร์ตบอทในแอป และอัตรา FX
   - 🛑 **STOP: ถ้ายังไม่มีขั้นตอนของ reviews#53 ให้หยุดที่นี่ ห้ามทำขั้นที่ 9** แล้วถอยกลับไป testnet ตามหัวข้อ 8 (บอทยังปิดอยู่จากขั้นที่ 2 จึงไม่มีการเข้าไม้)
9. **เปิดบอท:**
   ```bash
   # ใช้ api() กับ $H จากขั้นที่ 7 (shell เดียวกัน)
   api -X POST -H "Content-Type: application/json" \
     -d '{"enableBot":true}' $H/trading/execution/reset-circuit-breaker
   ```
   - ถ้ามีไม้ `CLOSING` หรือไม้จาก venue อื่น หรือ reconcile ไม่ผ่าน ระบบจะไม่ยอมปลดล็อก
10. **บันทึก**ลง `FORWARD_TEST.md` §12
    - วันเวลาที่ arm
    - image SHA
    - ยอดเริ่มต้น
    - ผลตรวจ key
    - ผู้ตัดสินใจ

หลัง arm ถ้าตลาดยังเป็นขาลง (D1 BEAR) **บอทจะไม่เข้าไม้เลย** เป็นเรื่องปกติ

---

## 7. สิ่งที่ต้องเช็ก

**วันแรกหลัง arm** และทุกวันหลังจากนั้น
- `/api/health` เป็น `ok` และ `bars.status` = `fresh` (ถ้า `stale` = บอทไม่ได้ประเมินแท่งใหม่ ห้ามถือว่าบอท "เฝ้าตลาด" อยู่)
- healthchecks.io (dead-man) เป็นสีเขียว ถ้าตั้ง `DEADMAN_PING_URL` ไว้
- `GET /api/trading/bot/decisions?limit=10` (ใส่ `x-api-key`) ต้องมีแถวของแท่ง 4 ชม. ล่าสุดทุกแท่ง แต่ละแถวบอกเหตุผลว่าทำไมเข้า/ไม่เข้าไม้ (`REDIS_DOWN`, `IOC_EXPIRED`, `STALE_DATA`, ...)
- reconcile ผ่านทุกรอบ
- open orders บน Binance UI ตรงกับในแอป
- ไม่มี Circuit Breaker
- สรุปรายวันทาง LINE มาตามปกติ

**เมื่อไม้ LIVE ไม้แรกเกิด** (อาจเป็นหลายสัปดาห์หลัง arm) ภายใน 10 นาทีต้องเห็น
1. ใน Binance UI: คำสั่ง BUY fill แล้ว และมีคำสั่ง **STOP_LOSS_LIMIT** ฝั่งขายค้างอยู่ โดย stop price ตรงกับ SL ในแอป
2. ในตาราง `exchange_orders`
   - `ENTRY_BUY` เป็น `FILLED`
   - `commission` มากกว่า 0 และมี `commission_asset` (บน testnet ค่านี้เป็น 0 เสมอ ไม้แรกบน LIVE จึงเป็นครั้งแรกที่เส้นทางค่าธรรมเนียมทำงานจริง)
   - `INITIAL_SL` เป็น `NEW`
3. ขนาดไม้: ความเสี่ยงของไม้ (initial risk) ≈ 1% ของพอร์ตบอท
4. reconcile ผ่าน
5. เทียบกับ twin: แท่งสัญญาณเดียวกัน และ SL เริ่มต้นเดียวกัน (`FORWARD_TEST.md` §6a)

**ทุกครั้งที่แท่ง 4 ชม. ปิดระหว่างถือไม้**
- SL ใหม่ (`TRAILING_SL`) ถูกวางบน Binance และตัวเก่าถูกยกเลิก
- หลังแท่งปิดแต่ละแท่ง ต้องมี SL บน Binance **ตัวเดียวพอดี** (ไม่ซ้อนกันสองตัว)
- ช่วงที่ไม่มี SL ไม่กี่วินาทีตอนเลื่อน SL เป็นเรื่องปกติ เพราะแอปยกเลิกตัวเก่าก่อนแล้วจึงวางตัวใหม่ แต่ถ้าหลังแท่งปิดแล้วยังไม่มี SL เลย ให้ถือเป็นเหตุผิดปกติ

**เมื่อปิดไม้**
- บันทึกราคาออกและค่าธรรมเนียมแล้ว
- สมุดบัญชีรวมเป็น 0
- reconcile ผ่าน
- บันทึก drift ของ R เทียบกับ twin (`FORWARD_TEST.md` §6b)

---

## 8. หยุดฉุกเฉิน / ถอยกลับ (เรียงจากเบาไปหนัก)

| ระดับ | ทำอะไร | ผล |
| :--- | :--- | :--- |
| 1. หยุดเข้าไม้ใหม่ | Kill Switch **ไม่ flatten** (ปุ่ม 🛑, `/kill` ใน LINE, หรือ `POST /api/trading/execution/kill-switch` ด้วย `{"reason":"...","flatten":false}`) | ปิดบอท + ล็อก CB + ยกเลิกเฉพาะคำสั่งเข้าไม้ **SL บน Binance ยังอยู่** กันการเปิดไม้ใหม่รวม `MANUAL` เมื่อ CB ทำงาน และในโหมด `BINANCE_LIVE` การเปิดไม้ `MANUAL` ถูกบล็อกตายตัวทุกกรณี (PR #34 / reviews#62) |
| 2. ปิดไม้ทั้งหมด | Kill Switch **flatten** (`/kill flatten` หรือ `"flatten":true`) | ปิดทีละไม้ แล้วดูผลรายไม้ (`CLOSED` / `SL_RESTORED` / `FAILED`) ถ้ามี `FAILED` ให้จัดการใน Binance UI ด้วยมือ แล้ว reconcile |
| 3. Disarm | ตั้ง `BINANCE_LIVE_ARMED=false` แล้ว `up -d btc-terminal` | แอปปฏิเสธทุกคำสั่ง signed จึงดูแล SL และ reconcile ไม่ได้ แต่ SL ที่วางบน Binance แล้วยังทำงาน **ทำหลังระดับ 1 หรือ 2 เท่านั้น** |
| 4. สงสัยว่า key หรือ VPS ถูกเจาะ | ลบ API key ใน Binance ทันที → `docker compose ... stop btc-terminal` → หมุน secret ทุกตัวใน `.env.prod` | คำสั่งที่ค้างบน Binance**ยังอยู่**หลังลบ key [R] ต้องตรวจและจัดการเองใน Binance UI หลังจัดการมือ ยอดในแอปจะไม่ตรงกับ Binance ต้อง audit กับ reviewer ก่อน arm ใหม่ |

**ถอยกลับไป testnet**
- ทำได้เมื่อไม่มีไม้ LIVE `OPEN`/`CLOSING` แล้วเท่านั้น
- ขั้นตอน: `cp .env.prod.testnet .env.prod` → `up -d btc-terminal` → reconcile
- ลบไฟล์ `.env.prod.testnet` เมื่อไม่ใช้แล้ว เพราะมี secret

**ทุกครั้งที่ใช้ระดับ 2 ขึ้นไป** ให้บันทึกเหตุการณ์ลง `FORWARD_TEST.md` §12 และเปิด issue ใน review tracker

---

## 9. ตู้เซฟและกำไรที่ตัด: ถ้าจะเก็บจริง ต้องถอนเองด้วยมือ

"ตู้เซฟ" และ Profit Skim เป็น**ตัวเลขในสมุดบัญชีของแอปเท่านั้น** (reviews#72)
- ตอน skim แอปแค่บันทึก ledger จาก `BOT_FREE` ไป `VAULT` ไม่มีคำสั่งใดไปที่ Binance
- เงินจริงทั้งหมดยังอยู่ใน sub-account เดียวกับพอร์ตบอท ยอดตู้เซฟจึงไม่ได้กันความเสี่ยงฝั่ง exchange (key รั่ว, บัญชีถูกระงับ, ถอนไม่ได้)
- key ปิดสิทธิ์ถอน (ข้อ 2) บอทจึงถอนให้ไม่ได้ **ห้ามเปิดสิทธิ์ถอนหรือ Internal/Universal Transfer เพื่อให้บอททำแทน**
- บนหน้าเว็บโหมด TESTNET/LIVE การ์ดตู้เซฟขึ้นป้าย "บัญชีภายใน" และ LINE ตอนปิดไม้ที่มี skim จะบอกว่าเงินยังอยู่บน Binance

**ก่อน arm**
- บอทคิดขนาดไม้จากพอร์ตบอทเท่านั้น จึงไม่ต้องใช้เงินส่วนตู้เซฟบนกระดานเลย ส่วนนั้นเก็บไว้ในบัญชีธนาคารได้ และโอนเข้า sub-account แค่ทุนพอร์ตบอท (ข้อ 1)

**เมื่อได้ LINE "ตัดกำไรเข้าตู้เซฟ ฿X"** ถ้าจะเก็บกำไรนั้นไว้นอก exchange ให้เจ้าของทำเองใน Binance UI
1. เปิด `/api/trading/account` จด `botFreeBalanceThb` และ `usdThb`
2. ใน sub-account ต้องเหลือ USDT ว่าง**ไม่น้อยกว่า** `botFreeBalanceThb / usdThb` บวกเผื่อค่าธรรมเนียม ไม่งั้นคำสั่งซื้อไม้ถัดไปจะโดน Binance ปฏิเสธเพราะเงินไม่พอ
3. ย้าย USDT ส่วนเกิน (ไม่เกิน ฿X ÷ `usdThb`) จาก sub-account ไปบัญชีหลักใน Binance UI แล้วถอนเข้าธนาคารตามปกติ [R]
4. ห้ามขายหรือย้าย BTC ใน sub-account (ข้อ 1 ข้อ 3) เพราะ BTC ที่ถืออยู่เป็นของไม้บอท
5. หลังย้าย ให้ดูว่า reconcile ยังผ่าน (reconcile เทียบแค่ BTC การย้าย USDT จึงไม่ทำให้ Circuit Breaker ล็อก)
6. แอป**ยังไม่มีปุ่มบันทึกการถอน** ตัวเลขตู้เซฟในแอปจะไม่ลดลง ให้จดวันที่และยอดที่ถอนไว้เอง (ยอดตู้เซฟในแอปจึงไม่ได้บอกว่าเงินอยู่ที่ไหนจริง)

ทุกขั้นในหัวข้อนี้เป็นการกระทำของเจ้าของเท่านั้น แอปไม่มีและจะไม่มีคำสั่งถอนอัตโนมัติ

*หัวข้อ 9 ตรวจกับโค้ดของ reviews#72 (`getVaultCopy` / `skimAlertNoteTh` ใน `src/trading/owner-copy.util.ts`)*

---
*ตรวจกับโค้ดบน `main` @ `5a96426` (2026-12-26 รวม PR #34 `reviews#62` และ PR #35 `reviews#92`) ได้แก่ การล็อกโฮสต์ LIVE, `BINANCE_LIVE_ARMED`, `LIVE_MAX_ORDER_NOTIONAL_USD`, pre-arm checks (`apiRestrictions` + clock skew `±1000 ms`), การบล็อก `MANUAL` ใน `BINANCE_LIVE`, cross-venue lock และพฤติกรรม Kill Switch ตาม `src/trading/execution.adapter.ts` และ `src/trading/trading.service.ts`*
