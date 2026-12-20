# PixelElectro — الموقع (Website)

ملفات ثابتة (HTML/CSS/JS) تترفع على أي استضافة: Hostinger، Netlify، Cloudflare Pages، GitHub Pages أو أي سيرفر.
Static files. Upload the whole folder to any host. No Node needed.

## الربط بالداش بورد / Connecting to the dashboard
1. افتح `config.js` واكتب عنوان الداش بورد:
   `window.PE_API = "https://admin.yourdomain.com";`
2. على سيرفر الداش بورد ضيف متغير البيئة `PE_SITE_ORIGIN` بعنوان الموقع، مثال:
   `PE_SITE_ORIGIN=https://yourdomain.com,https://www.yourdomain.com`
3. اللي بيتنشر من الداش بيظهر في الموقع فورًا. لو الداش مش متاح، الموقع بيعرض المحتوى المدمج فيه ومبيقعش.

الموقع جاهز للرفع على GitHub ثم Vercel (Framework: Other، من غير Build Command، Output Directory فاضي).

لو سيبت `PE_API` فاضي، الموقع هيشتغل بمحتواه المدمج فقط (من غير فورم تواصل شغال).
