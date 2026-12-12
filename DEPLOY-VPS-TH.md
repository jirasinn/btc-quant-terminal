# คู่มือเอาบอท BTC ขึ้น Server (VPS) รัน 24/7 แบบละเอียดทีละขั้น

คู่มือนี้ออกแบบสำหรับคนไม่เคยทำ DevOps — ก๊อปวางตามทีละขั้น (ใช้เวลาประมาณ **10–15 นาที**) จบแล้วคุณ **ปิดคอมที่บ้านได้เลย** บอทจะรันให้ 24 ชม. พร้อมแจ้งเตือนเข้า LINE และมีหน้าเว็บ **Portainer** ให้คลิกสั่ง Restart/ดู Log ได้โดยไม่ต้องเข้าจอดำอีก!

---

## ขั้นที่ 0: เตรียม 3 อย่างก่อนเริ่ม
1. **อัปโหลดโค้ด `btc-quant-terminal` ขึ้น GitHub** ของคุณ (ตั้งเป็น Repo ใหม่ชื่อ `btc-quant-terminal`)
   - *เช็กด้วยว่า* `line-webhook-bot-go` บน GitHub ตั้งเป็น Public (หรือถ้าเป็น Private ให้ `git clone` ลง VPS แยกอีกโฟลเดอร์)
2. **สมัคร Tailscale ฟรี** ที่ https://tailscale.com (ล็อกอินด้วย Google/GitHub แล้วโหลดแอป **Tailscale** ติดมือถือ + PC ไว้เลย)
3. **เช่า VPS (งบ ~160–200 บาท/เดือน)**
   - แนะนำ **Hetzner** (แผน **CX22 · 4 GB RAM · ~€4/เดือน**) หรือ **DigitalOcean / Vultr** (แผน **2 GB RAM · Ubuntu 24.04 LTS · โซน Singapore**)
   - ตอนสร้างเครื่อง เลือกระบบปฏิบัติการเป็น **Ubuntu 24.04 LTS** และตั้งรหัสผ่าน root (หรือ SSH Key)

---

## ขั้นที่ 1: เข้าเครื่อง VPS แล้วลง Docker + Tailscale (ทำครั้งเดียว)

เปิด PowerShell บน PC แล้วพิมพ์เชื่อมเข้า VPS (เปลี่ยน `x.x.x.x` เป็น IP ของ VPS ที่เช่ามา):
```powershell
ssh root@x.x.x.x
```

พอเข้าจอดำของ VPS ได้แล้ว ก๊อปวางทีละชุดนี้:
```bash
# 1. ลง Docker
curl -fsSL https://get.docker.com | sh

# 2. ลง Tailscale (VPN ส่วนตัวฟรี)
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```
> มันจะขึ้นลิงก์ `https://login.tailscale.com/...` → ก๊อปลิงก์ไปเปิดในเบราว์เซอร์เพื่อกดยืนยัน จากนั้นรันคำสั่งนี้เพื่อดู **IP ส่วนตัว (`100.x.y.z`)** แล้วจดเก็บไว้:
```bash
tailscale ip -4
```

*(ถ้าเช่าเครื่อง RAM 1 GB ให้เพิ่ม Swap 2 GB กันแรมเต็มตอน build ด้วยคำสั่งนี้; ถ้า RAM 2–4 GB ข้ามได้)*:
```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

---

## ขั้นที่ 2: ดึงโค้ดบอทลง VPS และใส่รหัสลับ `.env.prod`

```bash
git clone https://github.com/jirasinn/btc-quant-terminal.git
cd btc-quant-terminal
cp .env.prod.example .env.prod
```

สร้างรหัสสุ่ม 3 ชุดเก็บไว้ก่อน (รันแล้วก๊อปข้อความที่ได้ออกมา):
```bash
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
echo "BTC_API_KEY=$(openssl rand -hex 32)"
echo "NOTIFY_API_KEY=$(openssl rand -hex 32)"
```

เปิดแก้ไขไฟล์ `.env.prod`:
```bash
nano .env.prod
```
เติมค่าให้ครบทั้ง 4 หมวด:
- `POSTGRES_PASSWORD` → รหัสสุ่มชุดที่ 1
- `DASHBOARD_BIND` → IP Tailscale (`100.x.y.z`)
- `CORS_ORIGIN` → `http://localhost:3006,http://127.0.0.1:3006,http://100.x.y.z:3006` *(เปลี่ยน `100.x.y.z` ให้ตรงกัน!)*
- `LINE_CHANNEL_SECRET`, `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_DEFAULT_USER_ID` → ค่าเดิมจาก LINE Developers
- `BTC_API_KEY`, `NOTIFY_API_KEY` → รหัสสุ่มชุดที่ 2 และ 3 *(จด `BTC_API_KEY` เก็บไว้ใส่ตอนเปิดเว็บครั้งแรก!)*

กด **`Ctrl + O`** → **`Enter`** เพื่อบันทึก แล้วกด **`Ctrl + X`** เพื่อออก

---

## ขั้นที่ 3: สั่งเปิดระบบทั้ง 6 ตัวในคำสั่งเดียว!

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d
```
*(image มาจาก GHCR ตาม `BTC_IMAGE_TAG` / `LINE_BOT_IMAGE_TAG` ใน `.env.prod` ไม่ได้ build บนเครื่อง)*
รอประมาณ 2–3 นาที (ครั้งแรกมันจะสร้างตัวบอท NestJS + Go Bot + ฐานข้อมูล + Cloudflare + Portainer ให้ครบอัตโนมัติ)

เช็กว่าทุกตัวเขียว (`healthy` / `Up`):
```bash
docker compose -f docker-compose.prod.yml ps
```

---

## ขั้นที่ 4: เชื่อม LINE 2-Way (ฟรี ไม่ต้องซื้อโดเมน)

ดึงลิงก์ HTTPS ฟรีจาก Cloudflare:
```bash
docker compose -f docker-compose.prod.yml logs cloudflared | grep trycloudflare.com
```
จะได้ลิงก์ประมาณ `https://xxxx-xxxx.trycloudflare.com`
1. เข้าเว็บ **LINE Developers Console → Messaging API → Webhook settings**
2. ใส่ **Webhook URL:** `https://xxxx-xxxx.trycloudflare.com/webhook`
3. กด **Verify** (ต้องขึ้น `Success`) และเปิด **Use webhook = ON**

> **ทิปให้ลิงก์ถาวรไม่เปลี่ยนตอนรีเครื่อง (ฟรี 100%):** สมัคร Cloudflare ฟรี → สร้าง Zero Trust Tunnel → ก๊อป Token มาเปลี่ยนบรรทัด `command` ของ `cloudflared` ใน `docker-compose.prod.yml` เป็น `["tunnel", "--no-autoupdate", "run", "--token", "<TOKEN>"]`

---

## ขั้นที่ 5: เปิดใช้งานจากมือถือและ PC ได้เลย!

เปิดแอป **Tailscale** บนมือถือหรือ PC ของคุณให้เชื่อมต่อก่อน แล้วเข้า 2 เว็บนี้ได้เลย:
1. **หน้าเว็บบอท BTC:** `http://<tailscale-ip>:3006`
   - ครั้งแรกมันจะเด้งถาม `API Key` → วางค่า `BTC_API_KEY` ที่จดไว้ (จำไว้ในเบราว์เซอร์ครั้งเดียว)
   - กดเข้าแท็บ **`4. กระเป๋า & LINE`** → กด **`📩 ทดสอบส่งการ์ดเข้า LINE`**
2. **หน้าเว็บคุม Server (Portainer):** `http://<tailscale-ip>:9000`
   - ตั้งรหัส Admin ครั้งแรก → จากนั้นคุณกดดูไฟเขียว/แดง, ดู Log, กด Restart บอททุกตัวได้จากหน้าเว็บนี้เลย **ไม่ต้องเปิดจอดำอีกแล้ว!**

---

## วิธีอัปเดตโค้ดในอนาคต (เมื่อเราปรับสูตรใหม่)
`docker-compose.prod.yml` ดึง image สำเร็จรูปจาก GHCR ตาม `BTC_IMAGE_TAG` / `LINE_BOT_IMAGE_TAG` ใน `.env.prod` (ไม่ได้ build จากโค้ดบนเครื่อง) ดังนั้น **`git pull` + `--build` อย่างเดียวจะไม่เปลี่ยนโค้ดที่รันอยู่** ต้องเปลี่ยน tag ด้วย:

1. รอ CI บน `main` ผ่าน (job `Build & Push GHCR Images` ต้อง success) แล้วจด commit SHA เต็ม 40 ตัว
2. เข้า SSH แล้วรัน (แทน `<SHA>` ด้วย SHA เต็ม):
```bash
cd ~/btc-quant-terminal && git pull
grep IMAGE_TAG .env.prod   # จดค่าเดิมไว้ ใช้ rollback
sed -i 's/^BTC_IMAGE_TAG=.*/BTC_IMAGE_TAG=sha-<SHA>/' .env.prod
docker compose -f docker-compose.prod.yml --env-file .env.prod pull
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d
docker inspect --format '{{.Config.Image}}' btc-quant-terminal-btc-terminal-1   # ต้องเป็น sha ใหม่
curl -s http://<tailscale-ip>:3006/api/health   # uptimeSec ต้องเริ่มนับใหม่ (ค่าน้อย)
```
ถ้าแก้ `line-webhook-bot-go` ให้เปลี่ยน `LINE_BOT_IMAGE_TAG` แบบเดียวกัน (SHA จาก repo นั้น)

**Rollback:** ใส่ tag เดิมที่จดไว้กลับใน `.env.prod` แล้ว `up -d` อีกรอบ
*(ข้อมูลพอร์ตและสมุดบัญชีใน PostgreSQL ไม่หายเพราะเก็บไว้ใน Docker Volume แยกต่างหาก)*
