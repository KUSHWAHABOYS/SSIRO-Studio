# TheHistoFy Studio Pro

**₹0/महीना • 100% लोकल-फर्स्ट लाइव ब्रॉडकास्टिंग स्टूडियो (StreamYard का लोकल विकल्प)**

यह सॉफ्टवेयर आपके अपने Windows PC/Laptop पर सीधे चलता है। आपकी सभी **Stream Keys (YouTube, Facebook, X/Custom RTMP)**, **YouTube Data API v3 Key**, **स्लाइड्स** और **HD `.webm` रिकॉर्डिंग** पूरी तरह आपके अपने कंप्यूटर पर सुरक्षित रहती हैं।

---

## मुख्य विशेषताएँ (Key Features)

- **Host Broadcast Cockpit (`host_studio.html`):**
  - सटीक 16:9 स्टेज (`Solo`, `Duo`, `VS` + 5 एम्ब्लम + टर्न टाइमर, `Grid`, `PPT`, `PPT Strip`, `Edit Stage`)
  - **Host Screen Share (`Screen`)**, **IFB Whisper Talkback** (केवल गेस्ट से निजी बातचीत), **Safe Draft (Push Live / Cancel)**, और **Keyboard Hotkeys (`1-7`, `M`, `V`, `H`, `←/→`)**
  - **Devices, Quality & TURN Settings:** माइक/कैमरा डिवाइस पिकर, `1080p 30FPS` / `720p 30FPS` / `1080p 60FPS` स्विच, और वैकल्पिक Custom TURN सर्वर
  - **Media & Branding:** `.pdf` व इमेज स्लाइड्स, MP4 वीडियो क्लिप प्लेयर, 30s इंट्रो काउंटडाउन, BGM म्यूज़िक प्लेयर, 1-क्लिक **Show Presets**, तथा Host नाम व UPI/वेबसाइट बार का लाइव एडिटर (ऑटो-सेव के साथ)
  - **16:9 Program Canvas Compositor + Web Audio Mixer + क्रैश-प्रूफ़ डिस्क रिकॉर्डिंग:** `REC` सीधे PC के `recordings/` फ़ोल्डर में `.webm` सेव करता है, साथ में **9:16 Vertical Shorts** क्लिप एक्सपोर्ट भी उपलब्ध है।
- **Guest Experience (`index.html`):**
  - आसान 3-फ़ील्ड जॉइन स्क्रीन, Green Room माइक मीटर, लाइव वेबकैम / स्क्रीन शेयर / स्लाइड्स अपलोड, और होस्ट के साथ प्राइवेट चैट।
- **Multi-Destination RTMP Engine (`server.js`):**
  - `FFmpeg tee` मक्सर से एक साथ YouTube, Facebook और X/Custom RTMP पर लाइव ब्रॉडकास्ट।
  - असली YouTube Live Chat API v3 सिंक और Host-Only Geo-IP / VPN Telemetry Dossier।
- **इन-ऐप हिंदी "गाइड" (Setup Guide):** हेडर में **गाइड** बटन से 5 आसान कदम देखें।

---

## तुरंत कैसे चलाएँ? (Quick Start)

### तरीका 1 — 1-क्लिक लॉन्चर (सबसे आसान)
1. फ़ोल्डर में मौजूद **`START_STUDIO.bat`** पर डबल-क्लिक करें।
2. पहली बार यह अपने-आप ज़रूरी पैकेज इंस्टॉल करेगा और ब्राउज़र में **`http://localhost:3000/host`** खोल देगा।
3. गेस्ट को जोड़ने के लिए **`http://localhost:3000/join/room-histofy-01`** (या Cloudflare HTTPS लिंक) भेजें।

### तरीका 2 — टर्मिनल (Command Prompt / PowerShell) से
```bash
npm install
npm start
```
फिर ब्राउज़र में खोलें:
- **Host Cockpit:** `http://localhost:3000/host`
- **Guest Join Link:** `http://localhost:3000/join/room-histofy-01`

---

## दूर बैठे गेस्ट्स के लिए मुफ़्त HTTPS लिंक (Cloudflare Free Tunnel)

यदि आपके मेहमान (Guests) घर से बाहर अलग इंटरनेट नेटवर्क पर हैं, तो वेबकैम व माइक के लिए **HTTPS** लिंक ज़रूरी होता है। आप मुफ़्त Cloudflare Tunnel इस्तेमाल कर सकते हैं:

```bash
winget install Cloudflare.cloudflared
cloudflared tunnel --url http://localhost:3000
```
*(यदि `cloudflared` इंस्टॉल है, तो `START_STUDIO.bat` इसे अपने-आप चालू कर देता है।)*  
मिले हुए `https://....trycloudflare.com` लिंक को Host के **Invite** मोडल में पेस्ट करें और गेस्ट को भेजें।

---

## स्टैंडअलोन Windows `.EXE` ऐप कैसे बनाएँ? (Desktop Packaging)

इस प्रोजेक्ट में **Electron** और **electron-builder** पहले से कॉन्फ़िगर हैं:

- डेस्कटॉप ऐप के रूप में टेस्ट करने के लिए:
  ```bash
  npm run electron:start
  ```
- Windows इंस्टॉलर (`.exe`) और Portable `.exe` बनाने के लिए (`dist/` फ़ोल्डर में बनेगा):
  ```bash
  npm run build:exe
  ```
*(वैकल्पिक कमर्शियल लाइसेंस गेट चालू करने के लिए `HISTOFY_REQUIRE_LICENSE=1` एनवायरनमेंट वेरिएबल या `license-required.flag` फ़ाइल का उपयोग किया जा सकता है।)*

---

## GitHub पर प्रोजेक्ट अपलोड (Push) कैसे करें?

यह प्रोजेक्ट पहले से Git वर्ज़न कंट्रोल में सुरक्षित है। अपने GitHub अकाउंट पर नई खाली रिपॉज़िटरी बनाने के बाद टर्मिनल में ये कमांड चलाएँ:

```bash
git remote add origin https://github.com/YOUR_USERNAME/TheHistoFy-Studio-Pro.git
git branch -M main
git push -u origin main
```

---

## दूसरों के लिए: EXE डाउनलोड कैसे करें (Co-host / दोस्त)

1. इस पेज पर दाईं तरफ़ **Releases** पर क्लिक करें → सबसे ऊपर वाले वर्ज़न में **`TheHistoFy-Studio-Pro-Setup-x.x.x.exe`** डाउनलोड करें।
2. उसे चलाकर इंस्टॉल करें। पहली बार खुलने पर यह अपने-आप मुफ़्त tunnel डाउनलोड करता है और आपके PC के हिसाब से वीडियो क्वालिटी चुनता है।
3. **हर इंसान का डेटा सिर्फ़ उसके अपने PC पर रहता है** (Stream Key, YouTube कनेक्शन, रिकॉर्डिंग, PIN)। यह कोड में या GitHub पर नहीं जाता, और किसी दूसरे के साथ साझा नहीं होता।
4. इंस्टॉल के बाद नए वर्ज़न आने पर ऐप अपने-आप अपडेट हो जाता है।

## मालिक के लिए: नया वर्ज़न कैसे निकालें
- कोड बदलकर `package.json` में `version` बढ़ाएँ, फिर `git tag v1.2.0 && git push --tags`। GitHub अपने-आप Windows installer बनाकर Releases में रख देता है।
