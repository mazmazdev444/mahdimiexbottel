/**
 * آخرین نسخه و لاگ تغییرات واقعی ربات جهت ارسال اعلان به ادمین در هنگام استقرار
 */
export const CURRENT_VERSION = "2.10.0";

export interface ChangelogItem {
  title: string;
  desc: string;
}

export interface Changelog {
  version: string;
  title: string;
  features: ChangelogItem[];
}

export const LATEST_CHANGELOG: Changelog = {
  version: CURRENT_VERSION,
  title: "فالبک خودکار ۴۰۰ در Call 2 مدل‌های Lite، مدیریت هوشمند و غیرتصاعدی کول‌داون و ادغام الیاس‌ها",
  features: [
    {
      title: "فالبک خودکار خطای ۴۰۰ برای Call 2 و مدل‌های لایت (gemini-3.5-flash-lite)",
      desc: "بازآزمایی آنی و موفق بدون thinkingConfig در صورت دریافت هرگونه خطای ۴۰۰ در هر دو مرحله Call 1 و Call 2 (با حفظ حالت ابزار NONE)، و به‌خاطرسپاری مدل در حافظه برای ساخت درخواست‌های بعدی بدون ارسال مجدد thinkingConfig.",
    },
    {
      title: "تثبیت زمان کول‌داون و حذف رشد تصاعدی (Non-Escalating Cooldown)",
      desc: "تثبیت دقیق مدت زمان تعلیق در سقف ۳۰۰ ثانیه (۵ دقیقه) برای خطاهای ۵۰۳ و تایم‌اوت‌ها، و جلوگیری از صعود ناصحیح مدت زمان به ۶۰۰، ۱۲۰۰ و ۱۸۰۰ ثانیه.",
    },
    {
      title: "تشخیص اختلال سراسری شبکه و سرورها بدون جریمه کاندیداها (Outage Safety)",
      desc: "در صورتی که تمام مدل‌های کاندیدا در پردازش یک پیام با تایم‌اوت یا خطای ۵۰۳ مواجه شوند، وضعیت به عنوان اختلال اینترنت/سرور شناسایی شده و کلیه کول‌داون‌ها بلافاصله صفر می‌شوند.",
    },
    {
      title: "ادغام کامل مدل‌های الیاس گوگل و رد کاندیدای تکراری (Duplicate Alias Skipping)",
      desc: "همگام‌سازی و کول‌داون مشترک بین gemini-3.7-flash با 3.8 و gemini-3.5-flash با 3.6، و رد کردن هوشمند مدل الیاس تکراری در همان پیام برای جلوگیری از اتلاف زمان.",
    },
  ],
};
