/**
 * آخرین نسخه و لاگ تغییرات واقعی ربات جهت ارسال اعلان به ادمین در هنگام استقرار
 */
export const CURRENT_VERSION = "2.12.0";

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
  title: "نشانگر زنده Thinking و تایپینگ با پشتیبانی از sendMessageDraft و فرمت‌دهی ضدخطای تلگرام",
  features: [
    {
      title: "ماژول ماژولار ThinkingIndicator با ساعت یکنواخت (Monotonic) و sendMessageDraft",
      desc: "پیاده‌سازی کلاس ThinkingIndicator و هلپر withThinkingIndicator با تایمر دقیق performance.now()، حفظ وضعیت typing هر ۴ ثانیه، استفاده از sendMessageDraft با draft_id یکتا در چت‌های خصوصی، فال‌بک خودکار به پیام موقت و ادیت در صورت خطا یا در گروه‌ها، مدیریت FloodWait و پاک‌سازی ایمن تایمرها در finally.",
    },
    {
      title: "اتصال نشانگر جدید به هندلرهای هوش مصنوعی و تصویر",
      desc: "یکپارچه‌سازی ThinkingIndicator در چت عمومی Gemini، خلاصه‌سازی گروه، تحلیل لینک، بنچمارک و تحلیل تصویر (photo.ts) و افزودن تایپینگ پیوسته به دستورات /summary، /translate، /explain و /proofread بدون شکستن جریان /stop و استریم خصوصی.",
    },
    {
      title: "ارتقای مبدل HTML و بخش‌بندی ایمن ۴۰۹۶ کاراکتری",
      desc: "پشتیبانی از استایل تودرتو (***bold italic***) و بک‌تیک دوتایی، محافظت از URLهای دارای آندرلاین قبل از ایتالیک‌سازی، ترازکننده LIFO تگ‌های متقاطع و بسته‌نشده (balanceTelegramHtmlTags)، جلوگیری از برش وسط تگ/موجودیت HTML در splitMessage و پاک‌سازی تگ‌ها در فال‌بک متنی (۳۲۳ تست پاس‌شده).",
    },
  ],
};
