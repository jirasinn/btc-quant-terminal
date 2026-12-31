# คู่มือเอาบอท BTC ขึ้น Server (VPS) รัน 24/7 แบบละเอียดทีละขั้น

คู่มือนี้ตรงกับ `docker-compose.prod.yml` ใน repo ซึ่งมี 5 service

| service | หน้าที่ |
| :--- | :--- |
| `postgres` | ฐานข้อมูล |
| `redis` | lock/cache |
| `db-init` | รัน migration ครั้งเดียวแล้วจบ |
| `btc-terminal` | ตัวบอท + หน้าเว็บ |
| `line-bot` | แจ้งเตือน LINE |

- หน้าเว็บเข้าได้ผ่าน **Tailscale** เท่านั้น
- LINE webhook ออกอินเทอร์เน็ตผ่าน **Tailscale Funnel**
- ไม่มี cloudflared และไม่มี Portainer

image ของแอป (`btc-terminal`, `db-init`, `line-bot`) ดึงสำเร็จรูปจาก GHCR ตาม tag ที่ pin ไว้ใน `.env.prod` ส่วน `postgres:16-alpine` และ `redis:7-alpine` ดึงจาก Docker Hub เครื่อง VPS ไม่ได้ build โค้ดเอง

> **เรื่องเงิน:** ค่า VPS ~160–200 บาท/เดือน **สูงกว่า**กำไรที่คาดหวังของบอทที่ทุนปัจจุบัน (วางแผนไว้ ~฿10–20/เดือน และ ~฿29–69/เดือนถ้าได้ตามค่าเฉลี่ยของ backtest ดู README หัวข้อ *What to Expect*) VPS นี้ใช้ร่วมกับ line-bot ด้วย ให้มองเป็นค่าเรียน ไม่ใช่การลงทุน

---

## ขั้นที่ 0: เตรียมก่อนเริ่ม
1. **บัญชี Tailscale** (ฟรี) ที่ https://tailscale.com ลงแอป Tailscale ไว้ในมือถือและ PC
2. **SSH key บน PC** ถ้ายังไม่มี ให้เปิด PowerShell แล้วรัน `ssh-keygen -t ed25519` (ตั้ง passphrase ด้วย)
3. **เช่า VPS** Ubuntu 24.04 LTS RAM 2–4 GB (เช่น Hetzner CX22 หรือ DigitalOcean/Vultr โซน Singapore)
   - ตอนสร้างเครื่องให้ใส่ **SSH public key** (`~/.ssh/id_ed25519.pub`) **ไม่ใช้รหัสผ่าน root**
   - จดวิธีเข้า console ฉุกเฉินของผู้ให้บริการไว้ด้วย เผื่อล็อกตัวเองออกจาก SSH

---

## ขั้นที่ 1: เข้าเครื่องครั้งแรก + ปิดช่องโหว่พื้นฐาน (ทำครั้งเดียว)

```powershell
ssh root@<public-ip>
```

**1.1 สร้าง user ปกติที่ใช้ sudo ได้ และคัดลอก SSH key ไปให้**
```bash
adduser bot                      # ตั้งรหัสผ่าน (ใช้ตอน sudo)
usermod -aG sudo bot
install -d -m 700 -o bot -g bot /home/bot/.ssh
install -m 600 -o bot -g bot /root/.ssh/authorized_keys /home/bot/.ssh/authorized_keys
```

**1.2 ทดสอบก่อนปิด root:** เปิด PowerShell **หน้าต่างใหม่** แล้วรัน `ssh bot@<public-ip>` ต้องเข้าได้และ `sudo -v` ได้ **ถ้าไม่ได้ อย่าทำขั้น 1.3**

**1.3 ปิดการล็อกอินด้วยรหัสผ่าน และห้าม root ล็อกอิน**
```bash
sudo tee /etc/ssh/sshd_config.d/00-hardening.conf >/dev/null <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
sudo sshd -t && sudo systemctl restart ssh
sudo sshd -T | grep -Ei '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin) '
```
ต้องได้ `no` ทั้งสามบรรทัด

ไฟล์ชื่อขึ้นต้น `00-` เพราะ sshd ใช้ค่าที่อ่านเจอก่อน ไฟล์นี้จึงชนะไฟล์ที่ cloud-init สร้างไว้

**1.4 อัปเดตความปลอดภัยอัตโนมัติ**
```bash
sudo apt update && sudo apt -y upgrade
sudo apt install -y unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades
```
ถ้ามีอัปเดต kernel ต้อง reboot เอง ให้เลือกเวลาที่ไม่ตรงกับแท่ง 4 ชม. ปิด (ดูขั้นที่ 7)

**1.5 ลง Docker + Tailscale**
```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker bot      # ออกแล้วเข้า SSH ใหม่ให้มีผล (กลุ่ม docker มีสิทธิ์เท่า root)
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up                # เปิดลิงก์ที่ขึ้นมาเพื่อยืนยัน
tailscale ip -4                  # จด IP 100.x.y.z ไว้
```

**1.6 Firewall (ufw)**
```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH           # ต้องมีก่อน enable ไม่งั้นจะโดนล็อกออก
sudo ufw allow in on tailscale0
sudo ufw enable
sudo ufw status verbose
```

พอ `ssh bot@100.x.y.z` ผ่าน Tailscale ใช้ได้แน่นอนแล้ว จะปิด SSH ฝั่ง public ก็ได้ด้วย `sudo ufw delete allow OpenSSH` ถ้ายังเปิด SSH ฝั่ง public ไว้ แนะนำลง `fail2ban`

> **สำคัญ [R]:** พอร์ตที่ Docker publish **ไม่ผ่าน ufw** compose นี้ปลอดภัยเพราะผูกพอร์ตไว้กับ IP ส่วนตัว
> - หน้าเว็บผูกกับ `DASHBOARD_BIND` (IP Tailscale)
> - line-bot ผูกกับ `127.0.0.1`
>
> **ห้ามแก้ให้เป็น `0.0.0.0`**

**1.7 นาฬิกาเครื่องต้องตรง** (Binance ปฏิเสธคำสั่งที่ timestamp เพี้ยน)
```bash
timedatectl                      # ต้องเห็น "System clock synchronized: yes" และ "NTP service: active"
sudo timedatectl set-ntp true    # ถ้ายังไม่ active
```
เทียบกับเวลาของ Binance (endpoint สาธารณะ ไม่ต้องใช้ key)
```bash
python3 - <<'EOF'
import json, time, urllib.request
t0 = time.time()
srv = json.load(urllib.request.urlopen("https://api.binance.com/api/v3/time", timeout=10))["serverTime"]
t1 = time.time()
print(f"local - binance = {(t0 + t1) / 2 * 1000 - srv:+.0f} ms (round trip {(t1 - t0) * 1000:.0f} ms)")
EOF
```
ควรต่างกันไม่เกิน ±500 ms แอปตรวจเองด้วยใน `BINANCE_LIVE` pre-arm และปฏิเสธ `BUY` เมื่อเกิน ±1000 ms (reviews#51) เกณฑ์ ±500 ms ตรงนี้เข้มกว่า

> **ไม่ใช้ Portainer หรือเครื่องมือหน้าเว็บอื่นที่เปิดดู env ของ container ได้** env มี secret (Binance key, LINE token) ให้ดู log / restart ผ่าน SSH ตามคำสั่งในคู่มือนี้

---

## ขั้นที่ 2: ดึงโค้ดลง VPS และตั้งค่า `.env.prod`

```bash
cd ~
git clone https://github.com/jirasinn/btc-quant-terminal.git
cd btc-quant-terminal
cp .env.prod.example .env.prod
chmod 600 .env.prod
```

สร้างรหัสสุ่ม 3 ชุด
```bash
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
echo "BTC_API_KEY=$(openssl rand -hex 32)"
echo "NOTIFY_API_KEY=$(openssl rand -hex 32)"
```

แก้ไฟล์ด้วย `nano .env.prod` ให้ครบทุกหมวดตาม `.env.prod.example`

| หมวด | ตัวแปร | ใส่อะไร |
| :--- | :--- | :--- |
| ฐานข้อมูล | `POSTGRES_USER`, `POSTGRES_DB`, `POSTGRES_PASSWORD` | user/db ใช้ค่าเดิมได้ รหัสใช้ชุดที่ 1 |
| Tailscale | `DASHBOARD_BIND`, `CORS_ORIGIN` | IP `100.x.y.z` และ `http://localhost:3006,http://127.0.0.1:3006,http://100.x.y.z:3006` |
| LINE | `LINE_CHANNEL_SECRET`, `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_DEFAULT_USER_ID` | จาก LINE Developers |
| รหัสภายใน | `BTC_API_KEY`, `NOTIFY_API_KEY` | ชุดที่ 2 และ 3 (จด `BTC_API_KEY` ไว้ใช้ตอนเปิดเว็บ) |
| Binance OMS | `EXECUTION_MODE`, `BINANCE_BASE_URL`, `BINANCE_API_KEY`, `BINANCE_API_SECRET`, `BINANCE_LIVE_ARMED`, `SPOT_ORDER_TYPE`, `MAX_SLIPPAGE_BPS`, `EXCHANGE_BASELINE_BTC` | ตอนนี้ใช้ `EXECUTION_MODE=BINANCE_TESTNET` กับ `BINANCE_BASE_URL=https://testnet.binance.vision` คู่กับ key จาก testnet.binance.vision และ `BINANCE_LIVE_ARMED=false` **ห้ามใช้ key ตลาดจริงในโหมดนี้** การขึ้น LIVE ดู [`docs/LIVE-RUNBOOK-TH.md`](./docs/LIVE-RUNBOOK-TH.md) |
| Image tag | `BTC_IMAGE_TAG`, `LINE_BOT_IMAGE_TAG` | `sha-<commit SHA เต็ม 40 ตัว>` ของ build ที่ CI ผ่าน **ห้ามใช้ `latest`** (compose จะไม่ยอมรันถ้าไม่ได้ใส่) |

กด `Ctrl+O` → `Enter` เพื่อบันทึก แล้วกด `Ctrl+X` เพื่อออก

---

## ขั้นที่ 3: เปิดระบบ

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d
docker compose -f docker-compose.prod.yml --env-file .env.prod ps -a
```
ที่ถูกต้องคือ
- `postgres`, `redis`, `btc-terminal` ขึ้น `healthy`
- `line-bot` ขึ้น `Up`
- `db-init` ขึ้น `Exited (0)` (ทำ migration เสร็จแล้วจบ เป็นเรื่องปกติ)

ถ้าตัวไหนไม่ขึ้น ดู log
```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail 100 btc-terminal
```

### 3.1 health บอกความสดของข้อมูลแท่ง (reviews#57)
`/api/health` มีช่อง `bars` บอกอายุแท่ง 4 ชม. / D1 ล่าสุดที่บอทประเมินจริง
- `ok` = แท่งสด · `warming` = เพิ่งเปิด ยังไม่ได้ประเมินแท่งแรก (ไม่เกิน 15 นาที) · ทั้งสองแบบตอบ 200
- `stale` = แท่งค้าง (ปิดนานเกินรอบแท่ง + 15 นาที) หรือบอทไม่ได้ประเมินเกิน 10 นาที → ตอบ **503** container จะขึ้น `unhealthy`
- ถ้า btc-terminal `unhealthy` เพราะ `stale` ให้ดู `bars.reasons` และ log ก่อน · `line-bot` ยัง start ได้ปกติ (รอแค่ btc-terminal เริ่มทำงาน ไม่รอ healthy) จึงยังส่งแจ้งเตือนและรับ `/kill` ได้

### 3.2 Dead-man switch (ไม่บังคับ แต่แนะนำ · reviews#59)
บอทที่ค้างเงียบ ๆ ไม่มีใครเตือน จึงให้บริการนอกเครื่องคอยจับเวลาแทน
1. สมัคร healthchecks.io (ฟรี) → สร้าง check แบบ Simple: **Period 4 ชม. · Grace 1 ชม.** ตั้งช่องทางแจ้งเตือน (อีเมล/LINE/Telegram)
2. ก๊อป ping URL ใส่ `.env.prod`: `DEADMAN_PING_URL=https://hc-ping.com/<uuid>` แล้ว `up -d` ใหม่
3. บอท ping (GET เปล่า ไม่มีข้อมูลบัญชี) **เฉพาะตอนประเมินแท่งใหม่ที่สดจริง** และส่ง `<url>/fail` ทันทีเมื่อข้อมูลแท่งค้าง
4. ping ไม่ถึงเกิน Period+Grace → healthchecks แจ้งเตือนเอง แม้ VPS ดับทั้งเครื่อง
- URL นี้ถือเป็นความลับ (ใครมีก็ ping แทนได้) ห้าม commit

---

## ขั้นที่ 4: เชื่อม LINE webhook ผ่าน Tailscale Funnel

line-bot รับ webhook ที่ `127.0.0.1:8080` เปิดออกอินเทอร์เน็ตแบบ HTTPS ด้วย Funnel
```bash
sudo tailscale funnel --bg 8080
tailscale funnel status          # จะเห็น https://<ชื่อเครื่อง>.<tailnet>.ts.net
```
ถ้าขึ้นว่ายังไม่เปิด Funnel ให้ทำตามลิงก์ที่ขึ้นมาเพื่อเปิดสิทธิ์ใน admin console ของ Tailscale [R]

1. LINE Developers Console → Messaging API → Webhook settings
2. Webhook URL: `https://<ชื่อเครื่อง>.<tailnet>.ts.net/webhook`
3. กด **Verify** ต้องขึ้น Success แล้วเปิด **Use webhook = ON**

URL ของ Funnel ผูกกับชื่อเครื่อง จึงไม่เปลี่ยนเมื่อรีบูต

---

## ขั้นที่ 5: เปิดใช้งานจากมือถือ / PC

1. เปิดแอป Tailscale ให้เชื่อมต่อก่อน
2. เข้า `http://<tailscale-ip>:3006` ครั้งแรกจะถาม API Key ให้ใส่ `BTC_API_KEY`
   - หน้าเว็บจำ key ไว้**เฉพาะแท็บนั้น** (sessionStorage) ปิดแท็บหรือปิดเบราว์เซอร์แล้วต้องกรอกใหม่ เป็นเรื่องปกติ (reviews#81)
   - key นี้สั่งเทรดได้ทุกอย่าง จึงยังควรใช้เฉพาะเครื่องและเบราว์เซอร์ส่วนตัว
3. หน้า **ตั้งค่า** → กด **ทดสอบส่งการ์ดเข้า LINE**
4. ตรวจโหมดที่การ์ด "เชื่อมต่อกระดานจริง / Binance Testnet" ต้องเป็น `BINANCE_TESTNET`

---

## ขั้นที่ 6: Backup ฐานข้อมูล + ซ้อมกู้

**ข้อมูลหายได้จริง** Docker volume (`btc_pgdata_prod`) อยู่รอดตอน `up -d`, สร้าง container ใหม่ หรือรีบูต แต่**ไม่รอด**ในกรณีเหล่านี้
- ดิสก์หรือ VPS เสีย
- ผู้ให้บริการลบเครื่อง
- มีคนรัน `docker compose down -v` หรือ `docker volume rm`
- migration พัง

ประวัติไม้ สมุดบัญชี และ exchange orders คือหลักฐานของ forward test ที่ต้องเก็บหลายปี ถ้าหายต้องเริ่มนับใหม่ และในโหมด LIVE บอทจะไม่รู้จักออเดอร์บน Binance ของตัวเอง

**ห้ามใช้ `docker compose down -v` เด็ดขาด** (`-v` = ลบ volume ข้อมูลทิ้ง)

**6.1 Backup ด้วยสคริปต์** (รันจากโฟลเดอร์ repo)
```bash
cd ~/btc-quant-terminal
./scripts/backup-db.sh
ls -lh ~/backups
```
สคริปต์ทำ `pg_dump` แล้วเก็บไว้ที่ `~/backups/btc-YYYYmmddTHHMMSSZ.dump`

- ตรวจไฟล์ด้วย `pg_restore --list` ทุกครั้ง
- เก็บย้อนหลัง 14 วัน
- ถ้าพลาดจะจบด้วย exit code ไม่เป็น 0

**ไฟล์ dump มี secret อยู่ข้างใน** (เช่น LINE token ที่เก็บในตาราง account) สคริปต์จึงตั้งสิทธิ์ไฟล์เป็น 600 ถ้าส่งออกนอกเครื่อง ต้องส่งไปที่ส่วนตัวหรือเข้ารหัสเท่านั้น

**6.2 ตั้งให้รันทุกคืน** (VPS ใช้เวลา UTC ตรวจด้วย `timedatectl`)

```bash
crontab -e
```
สร้างโฟลเดอร์ก่อน เพราะ cron เขียน log ลง `~/backups` ก่อนสคริปต์จะได้สร้างโฟลเดอร์
```bash
mkdir -p ~/backups && chmod 700 ~/backups
```

เพิ่มบรรทัดนี้ (02:17 UTC = 09:17 เวลาไทย อยู่ห่างจากแท่ง 4 ชม. ปิด)
```cron
17 2 * * * cd $HOME/btc-quant-terminal && ./scripts/backup-db.sh >> $HOME/backups/backup.log 2>&1
```

จำกัดขนาด `backup.log` ด้วย logrotate (ทำครั้งเดียว ถ้าใช้ user อื่นที่ไม่ใช่ `bot` ให้แก้ path และชื่อ user)
```bash
sudo tee /etc/logrotate.d/btc-backup >/dev/null <<'EOF2'
/home/bot/backups/backup.log {
  su bot bot
  monthly
  rotate 6
  compress
  missingok
  notifempty
}
EOF2
sudo logrotate -d /etc/logrotate.d/btc-backup   # dry run ต้องไม่มี error
```

**ตอนนี้ยังไม่มีอะไรแจ้งเตือนเมื่อ backup พัง** (ไม่มี LINE ไม่มีอีเมล) ต้องเปิดดูเองอย่างน้อยสัปดาห์ละครั้ง
```bash
tail -n 5 ~/backups/backup.log     # บรรทัดล่าสุดต้องเป็น ok หรือ off-box copy ok
ls -lt ~/backups | head -n 5       # ต้องมีไฟล์ของเมื่อคืน
```

**6.3 ส่งสำเนาออกนอกเครื่อง** (backup ที่อยู่บน VPS เครื่องเดียวกันไม่ช่วยตอน VPS หาย) ตั้ง `OFFSITE_CMD` ไว้หน้าคำสั่งใน crontab สคริปต์จะส่ง path ของไฟล์ให้ในชื่อ `$1` เช่น

```cron
17 2 * * * cd $HOME/btc-quant-terminal && OFFSITE_CMD='scp -q "$1" me@100.a.b.c:btc-backups/' ./scripts/backup-db.sh >> $HOME/backups/backup.log 2>&1
```

- ตัวอย่างนี้ส่งไป PC ที่บ้านผ่าน Tailscale
- หรือใช้ `rclone copy "$1" <remote-ที่เข้ารหัส>:btc-backups/`
- ถ้าส่งออกไม่สำเร็จ สคริปต์จะจบด้วย exit code 4 แต่ไฟล์ในเครื่องยังอยู่

**6.4 ซ้อมกู้เดือนละครั้ง**
```bash
./scripts/restore-db-drill.sh                  # ใช้ไฟล์ล่าสุดใน ~/backups
./scripts/restore-db-drill.sh ~/backups/btc-20261214T021700Z.dump
```

ขั้นตอนของสคริปต์
1. กู้ dump ลง **container postgres ชั่วคราวแยกต่างหาก** ที่ไม่มี network (ไม่แตะฐานข้อมูลจริง)
2. นับแถว `positions`, `ledger_entries`, `exchange_orders` แล้วเทียบกับฐานจริง (แบบอ่านอย่างเดียว)
3. ตรวจว่าสมุดบัญชีรวมเป็น `0` ทุก journal
4. ลบ container ชั่วคราวทิ้ง

ผ่านคือได้ `DRILL PASS` ถ้าพลาดทางไหนก็ตามจะได้ `DRILL FAIL` และ exit code ไม่เป็น 0

หลังซ้อมเสร็จ ให้ตรวจว่าไม่มี volume ค้าง (สำเนาฐานข้อมูลชั่วคราวมี token อยู่ข้างใน)
```bash
docker volume ls -f dangling=true
```
- ต้องไม่มี volume ใหม่ที่เกิดตอนซ้อม
- ถ้ามี ให้ตรวจว่าเป็นของ drill จริง ก่อนลบด้วย `docker volume rm <ชื่อ>`
- **ห้ามใช้ `docker volume prune`** เพราะอาจลบ volume อื่นที่ไม่ได้ผูกกับ container อยู่ตอนนั้น

---

## ขั้นที่ 7: อัปเดตเวอร์ชัน (deploy แบบ pin tag)

`git pull` อย่างเดียว**ไม่เปลี่ยน**โค้ดที่รันอยู่ ต้องเปลี่ยน `BTC_IMAGE_TAG` ทุกครั้ง

### 7.1 เช็กลิสต์ก่อน deploy (ต้องผ่านทุกข้อ)

1. **CI ผ่าน:** job `Build & Push GHCR Images` บน `main` ต้อง success จด commit SHA เต็ม 40 ตัว
2. **เวลา:** ห้าม deploy ในช่วง **±10 นาที** รอบแท่ง 4 ชม. ปิด เพราะบอทส่งคำสั่งทันทีหลังแท่งปิด และตอนนี้แอปยังไม่รองานที่ค้างให้เสร็จก่อนปิดตัว (reviews#80)

   | แท่ง 4 ชม. ปิด | เวลา |
   | :--- | :--- |
   | UTC | 00, 04, 08, 12, 16, 20 |
   | เวลาไทย | 07, 11, 15, 19, 23, 03 |

3. **ไม่มีไม้ค้าง `CLOSING` และไม่มีออเดอร์ค้าง `PENDING`/`UNKNOWN`** (คำสั่งนี้อ่านอย่างเดียว)
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T postgres \
     sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' <<'SQL'
   SELECT 'position', status, venue, count(*) FROM positions
    WHERE status IN ('OPEN','CLOSING') AND is_simulated = false GROUP BY 2, 3;
   SELECT 'order', role, status, count(*) FROM exchange_orders
    WHERE status IN ('PENDING','UNKNOWN','PARTIALLY_FILLED') GROUP BY 2, 3;
   SQL
   ```
   - ต้อง**ไม่มี**แถว `CLOSING` และไม่มีแถว `order`
   - ไม้ `OPEN` deploy ได้ (เคยทดสอบ restart ขณะมีไม้เปิดใน E6) แต่ถ้าเลือกได้ ให้ deploy ตอนไม่มีไม้
4. **Reconcile ผ่าน:** หน้าเว็บกด **🔄 เช็กยอด & Reconcile** หรือ
   ```bash
   KEY=$(grep '^BTC_API_KEY=' .env.prod | cut -d= -f2-)
   # ส่ง header ผ่าน file descriptor เพื่อไม่ให้ key ไปโผล่ใน argv (ps / /proc)
   curl -s -X POST -H @<(printf 'X-API-Key: %s\n' "$KEY") http://<tailscale-ip>:3006/api/trading/execution/reconcile
   ```
5. **Backup ก่อนทุกครั้ง:** `./scripts/backup-db.sh` ต้องจบด้วย exit 0 แล้วจดชื่อไฟล์ไว้ เพราะ `db-init` จะรัน migration ของเวอร์ชันใหม่
6. **จด tag เดิม:** `grep IMAGE_TAG .env.prod`
7. **เวอร์ชันใหม่มี migration ไหม:** ถ้ามี การ rollback อาจต้องกู้จาก dump ข้อ 5
   ```bash
   git fetch -q && git diff --stat <SHA-เดิม> <SHA-ใหม่> -- prisma/migrations
   ```

### 7.2 Deploy
```bash
cd ~/btc-quant-terminal && git pull --ff-only
sed -i 's/^BTC_IMAGE_TAG=.*/BTC_IMAGE_TAG=sha-<SHA>/' .env.prod
docker compose -f docker-compose.prod.yml --env-file .env.prod pull
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d
```
ถ้าแก้ `line-webhook-bot-go` ให้เปลี่ยน `LINE_BOT_IMAGE_TAG` แบบเดียวกัน (ใช้ SHA ของ repo นั้น)

### 7.3 ยืนยันว่าตัวที่รันเปลี่ยนจริง (deploy จะนับว่าเสร็จเมื่อผ่านข้อนี้เท่านั้น)
```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod ps -a
docker inspect --format '{{.Config.Image}}' \
  "$(docker compose -f docker-compose.prod.yml --env-file .env.prod ps -q btc-terminal)"
curl -s http://<tailscale-ip>:3006/api/health
```
- `db-init` ต้องเป็น `Exited (0)` (migration ผ่าน)
- image ต้องเป็น `...:sha-<SHA ใหม่>`
- health ต้อง `"status":"ok"` และ `uptimeSec` ต้อง**เริ่มนับใหม่** (ค่าน้อย) · ถ้าเพิ่งเปิดอาจเห็น `warming` ไม่เกิน 15 นาที รอแล้วเช็กใหม่ ต้องได้ `ok` และ `bars.status` = `fresh`
- กด Reconcile อีกรอบ ต้องผ่าน
- โหมดในการ์ด execution ต้องเป็นโหมดเดิม (`BINANCE_TESTNET`)

### 7.4 Rollback
- **เวอร์ชันใหม่ไม่มี migration:** ใส่ tag เดิมกลับใน `.env.prod` แล้ว `pull` + `up -d` แล้วตรวจแบบข้อ 7.3
- **เวอร์ชันใหม่มี migration:** การถอย image **ไม่ได้ถอย** schema ของฐานข้อมูล
  - ถ้าตัวเก่ารันไม่ได้ หรือ `db-init` ของตัวเก่า fail [I] ต้องกู้ dump ก่อน deploy
  - **ข้อมูลที่เกิดหลังเวลา dump จะหาย** ทำเมื่อไม่มีไม้หรือออเดอร์ใหม่เกิดหลัง deploy เท่านั้น
  - ถ้าเป็นโหมด LIVE ให้ปรึกษา reviewer ก่อน
  ทั้งหมดรันเป็น**ก้อนเดียวที่หยุดทันทีเมื่อขั้นไหนพลาด** (`set -euo pipefail` ใน subshell) แก้ 2 ค่าบนสุดก่อนรัน
  ```bash
  cd ~/btc-quant-terminal
  (
    set -euo pipefail
    PRE="$HOME/backups/<dump-ก่อน-deploy>.dump"     # ไฟล์จากเช็กลิสต์ 7.1 ข้อ 5
    OLD_TAG='sha-<SHA-เดิม>'                         # จากเช็กลิสต์ 7.1 ข้อ 6
    dc() { docker compose -f docker-compose.prod.yml --env-file .env.prod "$@"; }

    # 1) ซ้อมกู้ไฟล์นี้ก่อน ต้อง DRILL PASS ไม่ผ่าน = หยุด ฐานจริงยังไม่ถูกแตะ
    ./scripts/restore-db-drill.sh "$PRE"
    # 2) เก็บสภาพปัจจุบันไว้ตรวจภายหลัง ต้อง exit 0 (อย่าตั้ง OFFSITE_CMD ตอนนี้)
    ./scripts/backup-db.sh
    # 3) หยุดแอป แล้วล้างฐานและกู้จาก dump ก่อน deploy
    dc stop btc-terminal line-bot
    dc exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
    dc exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < "$PRE"
    # 4) ถึงตรงนี้ได้แปลว่ากู้ผ่าน จึงใส่ tag เดิมแล้วเปิดแอป
    sed -i "s/^BTC_IMAGE_TAG=.*/BTC_IMAGE_TAG=$OLD_TAG/" .env.prod
    dc up -d
  )
  rc=$?; if [ "$rc" -eq 0 ]; then echo 'ROLLBACK OK: ตรวจต่อด้วยข้อ 7.3'; else echo "ROLLBACK STOPPED (exit $rc): อ่าน error ด้านบน"; fi
  ```
  - ต้องปิด subshell `( ... )` เป็นบรรทัดเดี่ยวแบบนี้ **ห้ามต่อท้ายด้วย `&&` หรือ `||`** เพราะ bash จะไม่สนใจ `set -e` ข้างใน แล้วรันต่อแม้ขั้นก่อนหน้าพลาด
  - ถ้าหยุดที่ขั้น 1 หรือ 2: ฐานจริงยังไม่ถูกแตะ แอปยังรันตามเดิม
  - ถ้าหยุดที่ขั้น 3 (เช่น `pg_restore` พัง): **แอปถูกหยุดไว้และห้าม `up -d`** เพราะฐานอาจว่างหรือกู้ไม่ครบ ให้กู้ใหม่จาก dump ของขั้น 2 (สภาพก่อน rollback) หรือปรึกษา reviewer
  - ขั้นตอนนี้ยังไม่เคยซ้อมบน VPS จริง ให้ซ้อมด้วย `restore-db-drill.sh` ให้คล่องก่อน

---

## กฎที่ต้องจำ
- **ห้ามสลับ `EXECUTION_MODE` ขณะมีไม้ `OPEN` หรือ `CLOSING`** บอทจะล็อกตัวเองถ้าเจอไม้จาก venue อื่น
- การขึ้นเงินจริงทำตาม [`docs/LIVE-RUNBOOK-TH.md`](./docs/LIVE-RUNBOOK-TH.md) เท่านั้น
- ห้าม deploy ช่วง clean window ของ soak เว้นแต่ตั้งใจเริ่มนับใหม่
- ห้ามใช้ image tag `latest` สำหรับระบบที่ส่งคำสั่งซื้อขาย
- ห้าม commit `.env.prod` หรือไฟล์ dump ขึ้น Git

---
*คู่มือนี้ตรวจกับ `docker-compose.prod.yml` @ `c01bb44` (2026-12-14) · `reviews#N` = เลข issue ใน review tracker ส่วนตัวของโปรเจกต์ · [R] = อ้างเอกสารภายนอก ควรตรวจกับเอกสารฉบับปัจจุบัน · [I] = อนุมาน ยังไม่ได้ทดสอบ*
