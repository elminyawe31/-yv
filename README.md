# ELMINYAWE — Premium Media Studio

<div align="center">

**ELMINYAWE MEDIA STUDIO v6** — محوّل الوسائط الفاخر من يوتيوب إلى روابط MP3 / MP4 مباشرة

The premium YouTube → MP3 / MP4 converter that generates **permanent, direct links under your own domain** — now on a hosting-proof architecture (v6).

</div>

---

## ✨ المميزات | Features

| | |
|---|---|
| 🎵 **MP3 & MP4** | جودات استوديو حتى 320K / فيديو حتى 1080p — Studio audio up to 320K, video up to 1080p |
| ⚡ **محركان بتجاوز تلقائي** | محرك 1 + محرك 2 مع فشل تلقائي سريع — Dual engines with instant failover |
| 🔗 **روابط دائمة بنطاقك** | `/e/ELMINYAWE-xxx.mp3` — Zero-compute streaming (307 → cloud storage) |
| ☁️ **تخزين OnlyFiles + سجلات Blob** | وسائط دائمة على OnlyFiles، والسجلات والإعدادات على Vercel Blob |
| 🛡️ **حواجز ضد الحرق** | حد يومي + حماية من البوتات + صفر بايتات وسائط عبر الحساب |
| 🌍 **ثنائي اللغة** | عربي / إنجليزي مع RTL كامل — Arabic / English with full RTL support |
| 👑 **لوحة تحكم مخفية** | للمشرف فقط — Hidden admin control panel |

---

## 🧠 لماذا v6؟ | What changed and why

| المشكلة في v5.x | الحل في v6 |
|---|---|
| **Catbox يحجب عناوين مراكز البيانات** — بما فيها كل سيرفرات Vercel: كل تحويل كان يحرق مهلته كاملة داخل 4 محاولات رفع محكوم عليها بالفشل | وسائط على **OnlyFiles** (يقبل IPs السحابة، Range مدعوم، دائم، 100MB/ملف) |
| **مخزن السجلات (ألبوم Catbox) غير قابل للوصول من الحوسبة** | مستند سجلات واحد على **Vercel Blob** — متغيرات البايب موجودة أصلًا في المشروع، صفر إعداد |
| **Solver قديم ميت + تعليق 110 ثانية** لكل محاولة | Solver الجديد افتراضيًا + **فحص صحة سريع (2.5 ثانية، كاش 10 دقائق)** — خدمة ميتة تُتجاهل فورًا |
| **ffmpeg غير موجود على Vercel** (القص والوسوم معطلة بصمت) | وسوم MP3 بـ **كاتب ID3 خالص من JavaScript** (تعمل فعلًا الآن)، والقص يفشل برسالة واضحة |
| **موقع عام بلا حدود** — سبب حرق الكوتا وحظر الحساب القديم | **حد يومي عام** (150/يوم افتراضيًا) + **حد لكل IP** + **بوابة ضد البوتات** |
| **بروكسي بايتات وسائط/صور عبر الحساب** | `/e/` تحويلة 307 + `/api/cover` تحويلة — **صفر بايتات وسائط عبر Vercel** |
| `tsconfig.json` لم يُرفع → فشل بناء v5.5 بالكامل | مُرفق الآن — البناء يعمل |

---

## 🚀 التشغيل المحلي | Local Development

```bash
# 1) Install dependencies (Node 20+ or Bun)
npm install        # or: bun install

# 2) (Optional) configure the environment
cp .env.example .env

# 3) Push the database schema (SQLite file auto-created)
npm run db:push

# 4) Start
npm run dev        # → http://localhost:3000
```

محليًا: الوسائط تُرفع لـ OnlyFiles أيضًا، والسجلات على SQLite. القص ووسوم MP4 تعمل إن كان ffmpeg مثبتًا.

## ☁️ النشر على Vercel | Deploy to Vercel

1. **push هذا المستودع إلى GitHub** — Push this repo to GitHub.
2. من Vercel: **Add New → Project → Import** مستودعك.
3. **Storage → Create Database → Blob** واربطه بالمشروع (متغيرات `BLOB_*` تُضاف تلقائيًا — السجلات والإعدادات تعيش عليه).
4. أضف المتغيرات من `.env.example` في **Settings → Environment Variables** — أهمها `ADMIN_PASSWORD`.
5. **Deploy** — لا حاجة لأي إعدادات بناء خاصة (`tsconfig.json` موجود في الريبو، و`prisma generate` يعمل ضمن البناء).

> **البنية على Vercel (v6):** وسائط → OnlyFiles (دائم) · سجلات وإعدادات → Blob · بث/تحميل → تحويلة 307 من نطاقك · حماية → حد يومي + حد لكل IP + بوابة بوتات. استهلاك الحساب: ثوانٍ حوسبة لكل تحويل فقط.

## 👑 لوحة التحكم المخفية | Hidden Admin Panel

- **الفتح:** اضغط شعار **ELMINYAWE MEDIA STUDIO** أسفل الموقع.
- **كلمة المرور:** عبر متغير `ADMIN_PASSWORD` — ⚠ **غيّرها فورًا** (القيم القديمة منشورة علنًا).

| الوظيفة | الشرح |
|---|---|
| **استبدال خدمة حل Turnstile** | الصق رابط الخدمة البديلة، اضغط **اختبار** ثم **حفظ واستبدال** — يسري فورًا دون إعادة نشر |
| **اختبار تخزين حقيقي** | يثبت دورة كاملة على Blob: كتابة → قراءة → تحقق → حذف |
| **مسح سجل العمليات** | حذف كل قيود التحويلات (للمشرف فقط) |

## ⚙️ المتغيرات | Environment Variables

| Variable | Default | Description |
|---|---|---|
| `ADMIN_PASSWORD` | — | ⚠ **مطلوب** — كلمة مرور لوحة التحكم |
| `ELMINYAWE_SOLVER_URL` | baked-in (cccc3632) | رابط خدمة حل Turnstile — Turnstile solver URL (`off` = تعطيل المحرك 1) |
| `ELMINYAWE_DAILY_LIMIT` | `150` | الحد اليومي العام للتحويلات (حماية الحساب) |
| `ELMINYAWE_HOURLY_PER_IP` | `10` | الحد الساعي لكل عنوان IP |
| `ELMINYAWE_BOT_GATE` | `1` | بواسة نفس-المصدر على `/api/convert` (`0` = تعطيل) |
| `ELMINYAWE_DIRECT_DOWNLOADS` | `1` | تحويلة 307 حتى لضغطات التحميل الصريحة (صفر بايتات عبر الحساب) |
| `MAX_FILE_MB` | `80` | الحد الأقصى لحجم الملف الواحد |
| `CONVERSION_DEADLINE_MS` | `180000` | مهلة التحويل الكاملة (≤ 200000) |
| `YTMP3GL_API_KEY` | auto | مفتاح بوابة المحرك 2 (يُكشط تلقائيًا عند 403) |
| `DATABASE_URL` | auto | SQLite محلي — للتطوير فقط |
| `BLOB_READ_WRITE_TOKEN` | auto | يُضاف تلقائيًا عند ربط Blob في Vercel |

## 🔒 الأمان والحماية | Security & Abuse Protection

- بوابة نفس-المصدر على `/api/convert` (كوكي `el_owner` أو Origin متطابق) — البوتات الساذجة تُرفض قبل أي عمل مدفوع.
- حد يومي عام على Blob (fail-open — عطل التخزين لا يوقف الموقع).
- حد ساعي لكل IP داخل الذاكرة لكل نسخة.
- جلسة أدمن موقّعة HMAC-SHA256 (12 ساعة) + مقارنة زمن ثابت + تحديد 8 محاولات/10 دقائق.
- CSP صارمة + HSTS في الإنتاج.

## 📁 البنية | Structure

```
src/
  app/                  # الصفحة + مسارات API (Next.js App Router)
    api/convert/        # تحويل بث NDJSON للتقدم الحي (حد يومي + بوابة بوتات)
    e/[file]/           # بث الملفات الناتجة — 307 للسحابة (صفر بايتات)
    api/admin/          # مصادقة المشرف + إدارة خدمة الحل
  components/site/      # واجهة ELMINYAWE (فاتحورة داكنة + ذهبية)
  lib/elminyawe/        # المحركات، التخزين (OnlyFiles)، السجلات (Blob)، الأمان
  lib/elminyawe/providers/   # engine1 (cdnframe+solver) · engine2 (ytmp3gl) · ytdlp (محلي)
prisma/schema.prisma    # Conversion + AdminSetting (وضع SQLite المحلي)
docstore.ts             # نقل Blob REST الخام (بلا SDK — bun.lock ثابت)
onlyfiles.ts            # رفع OnlyFiles + حل الروابط المباشرة (كاش 3 دقائق)
limiter.ts              # الحد اليومي + حد IP + بوابة البوتات
```

---

<div align="center">

© ELMINYAWE — جميع الحقوق محفوظة | All rights reserved.

</div>
