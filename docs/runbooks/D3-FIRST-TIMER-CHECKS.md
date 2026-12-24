# D3 — kişisel hesapla bağlanma yolunu seçmeden önce yapılacak iki kontrol

> **Bu doküman bilerek Türkçedir** (sahip talimatı, 2026-09-19). Depodaki diğer belgeler İngilizce kalır; bunu
> uygulayacak kişi sahibin kendisi olduğu için dili Türkçedir. İngilizce özeti gereken bir okuyucu olursa, çeviri
> değil bu dosya esas alınır.

**Karar:** sahibi 2026-09-19'da **D3 = CHECK** cevabını verdi (`process/lifecycle.json` → `ownerDecisions`,
`D3-UNKNOWN-DIRECTORY-FIRST-TIMER`). Bu cevap **yalnızca aşağıdaki iki ücretsiz kontrolü, sahibin kendi aboneliğinde**
yapmayı onaylar; başka hiçbir şeyi onaylamaz. Kontrolleri sahibi çalıştırır: kişisel Microsoft hesabı ve Azure erişimi
gerekir, bu çalışma ortamında ikisi de yoktur. Buradaki hiçbir adım kendiliğinden çalışmaz.

**Neden önce bu.** Kişisel bir Microsoft hesabıyla (outlook.com türü bir adresle) gelen müşteri, dizinini
bilmediğimiz için giriş ekranında geri çevriliyor. Bunu çözebilecek iki tasarım var:

- **DOMAIN** — müşteri dizininin adını yazar (örneğin `ad.onmicrosoft.com`) ve o dizine giriş yapar.
- **TEMPLATE** — müşteri kendi Azure portalından tek bir kurulum şablonu çalıştırır; şablon kimliği, bizim tam
  rolümüzü ve yetkilendirmeyi tek adımda oluşturur.

TEMPLATE tasarımı Ağustos'ta önerildi; sonrasında verdiğiniz üç karar kimlik modelini değiştirdi, dolayısıyla bugünkü
hâliyle hiç denenmedi. Bu iki kontrol, hangisinin gerçekten çalıştığını tahminle değil kanıtla belirler.

**Maliyet.** Buradaki hiçbir şey ücretlendirilmez. Birinci kontrol bir giriş denemesidir. İkinci kontrol dört ücretsiz
nesne türü oluşturur: kullanıcı tarafından atanan bir yönetilen kimlik, onun federasyon bilgisi, özel bir rol tanımı ve
bir rol ataması. Hiçbir sanal makine, disk, genel IP veya ağ kaynağı oluşturulmaz.

**Geriye ne kalır.** Her iki kontrol de siz silene kadar dizininizde veya aboneliğinizde bir iz bırakır. Silme adımları
her kontrolün sonunda yazılıdır.

---

## Kontrol 1 — dizine özel giriş, kişisel hesabı kabul ediyor mu?

**Neyi kanıtlar.** DOMAIN tasarımının ilk adımının çalışıp çalışmadığını: kişisel bir hesabın, bugün kendisini geri
çeviren "iş/okul hesapları" adresi yerine, doğrudan bir dizin adresinden giriş yapabilmesi.

**Gerekenler:**
- bir aboneliğe erişimi olan kişisel bir Microsoft hesabı (örneğin `fabrikam education` aboneliğinin sahibi hesap);
- o dizinin adı veya kimliği (Azure portalı → **Microsoft Entra ID** → *Genel bakış* → *Birincil etki alanı*, örneğin
  `adiniz.onmicrosoft.com`);
- hızlı bağlanma (express) uygulamasının istemci kimliği ve kayıtlı yönlendirme adresi; sunucu yapılandırmasından
  (`EXPRESS_APP_CLIENT_ID` / `EXPRESS_CLIENT_ID` ve `EXPRESS_REDIRECT_URI`). Bunlar gizli bilgi değildir.

**Adımlar:**
1. Gizli (özel) bir tarayıcı penceresi açın.
2. Aşağıdaki adresi üç değeri doldurarak açın (`state` ve `nonce` herhangi bir metin olabilir):

   ```
   https://login.microsoftonline.com/<dizin adı>/oauth2/v2.0/authorize?client_id=<istemci kimliği>&response_type=id_token&redirect_uri=<yönlendirme adresi, URL kodlanmış>&scope=openid%20profile&response_mode=form_post&state=d3check&nonce=d3check&prompt=select_account
   ```

   Bu adres, ürünün dizini bildiği durumda ürettiğinin aynısıdır
   (`packages/api/src/org/mt-onboarding/express-signin.ts` içindeki `buildSigninUrl`).
3. Kişisel hesapla giriş yapın.

**Not edilecekler:**
- **Çalıştı** — bir onay (consent) ekranına ve ardından bizim yönlendirme adresimize ulaştınız. Sonraki sayfanın hata
  göstermesi bu kontrol için önemli değildir. Ya da:
- **Reddedildi** — Microsoft'un sayfasındaki hata kodunu (`AADSTS` ile başlar) ve mesajını kopyalayın.

**Sonrasında silin.** Onay ekranını kabul ettiyseniz uygulamamız artık dizininizde görünür: Azure portalı →
**Microsoft Entra ID** → **Kurumsal uygulamalar** → istemci kimliğiyle bulun → **Sil**.

---

## Kontrol 2 — kişisel hesap, tek adımlık kurulum şablonunu kurabiliyor mu?

**Neyi kanıtlar.** TEMPLATE tasarımının kişisel hesap için mümkün olup olmadığını: müşterinin kendi portalından, dizin
yöneticisi olmadan, bir kimlik ile bizim özel rolümüzü ve atamasını oluşturabilmesi.

**Şablon:** [`d3-check-template.json`](d3-check-template.json). Hızlı bağlanmanın kullandığı rolün tam olarak aynısını
verir; bir test (`d3-check-template.spec.ts`) ikisi ayrışırsa başarısız olur, çünkü farklı bir rolle yapılan kontrol
kullanmadığımız bir rol hakkında bilgi verirdi. Şablondaki federasyon bilgisi, hiçbir zaman belirteç üretemeyecek bir
yer tutucuyu gösterir: bu kontrol kurulumun **izinli olduğunu** kanıtlar, belirteç alışverişinin çalıştığını değil.

**Adımlar:**
1. Azure portalına kişisel hesapla girin.
2. **Yeni ve boş** bir kaynak grubu oluşturun, örneğin `d3-check-rg`. (Yeni olması, silmeyi tek işleme indirir.)
3. **Özel şablon dağıt** (Deploy a custom template) → **Düzenleyicide kendi şablonunu oluştur** → dosyayı yapıştırın →
   **Kaydet**.
4. Aboneliğinizi ve `d3-check-rg` grubunu seçin, parametreleri olduğu gibi bırakın → **Gözden geçir + oluştur** →
   **Oluştur**.

**Not edilecekler:**
- **Çalıştı** — dağıtım *Başarılı* görünür. **Çıktılar** (Outputs) sekmesindeki dört değeri kopyalayın.
- **Reddedildi** — başarısız dağıtımın ayrıntılarındaki hata kodunu ve mesajını kopyalayın. Hangi kaynağı
  adlandırdığını da yazın (kimlik, rol tanımı veya atama); kişisel hesabın yapamadığı kısım odur.

**Sonrasında şu sırayla silin:**
1. `d3-check-rg` kaynak grubunu silin. Bu; kimliği, federasyon bilgisini ve o kapsamda yapılan rol atamasını kaldırır.
2. Abonelik → **Erişim denetimi (IAM)** → **Roller** → *Özel* olarak süzün → **Spot Gatekeeper D3 check (d3-check-rg)**
   → **Sil**. (Özel rol tanımı abonelik düzeyinde durur ve kaynak grubundan sonra da yaşamaya devam eder.)

---

## Sonuçlarla ne olacak

İki sonucu bana iletin: her biri için "çalıştı" ya da hatanın tam metni. Ardından DOMAIN ile TEMPLATE arasındaki
seçimi, her seçeneğin arkasındaki kanıtla birlikte ayrı bir karar olarak önünüze getireceğim. O zamana kadar kişisel
hesaplar Service Principal yoluna yönlendirilmeye devam eder; bu, D3 için kayıtlı "cevap verilmezse" durumudur.
