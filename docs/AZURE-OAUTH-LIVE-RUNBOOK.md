# Uygulama girişinden sonra Azure bağlantısı — canlı kabul rehberi

27 Eylül tek-dizin devamı: kişisel Microsoft kimliği doğrulandıktan sonra kuruluş/aynı oturum içinde tek bilinen geçerli dizin varsa aynı OAuth denemesi otomatik Azure yetkilendirmesine geçer; uygulamada ikinci Continue with Microsoft tıklaması yoktur. Canlı kabulde ilk Connect → Microsoft → kaynaklar yolunu, gerektiğinde Microsoft consent/MFA ekranını ve tek logical metric kaydını doğrulayın. Sıfır/çoklu dizin, eksik veya hatalı metadata sorgusu seçim/kurtarma ekranını korur. Başka org/actor/session dizinleri varsayılan olamaz. Eski directory-required URL'sini elle açmak tek başına yönlendirme yapmamalıdır. Otomatik devam yeni bir hesap/dizin denemesi döngüsüne dönüşmemeli; kaynak tenant ret verdiğinde açık retry gerekir.

26 Eylül 2026 kaynak sözleşmesi. Uygulama kendi hesabıyla giriş yapar; Microsoft yalnız girişten sonra bir Azure bağlantısı olarak kullanılır. Önceki 10/22 Eylül Microsoft uygulama girişi talimatları geçersizdir. Geçmiş dağıtım, güncel kodun yayında olduğunu veya gerçek Azure kabulünü kanıtlamaz. Güncel yayın sırası: [uygulama/bulut rollout rehberi](runbooks/app-cloud-rollout.md).

## Kullanıcı akışı

```mermaid
flowchart LR
  A[Uygulama hesabıyla giriş] --> B[Çalışma alanı]
  B --> C[Azure bağlantısı]
  C --> T[Microsoft hesabıyla doğrulama]
  T -->|Dizin biliniyor| D[Tenant bağlı Azure yetkisi ve actor bağlı callback]
  T -->|Azure dizini bilinmiyor| H[Dizin yardımı]
  H --> D
  D --> E[Kaynak tenant ve abonelik seçimi]
  E --> F[Tam VM listesi]
  F --> G[İsteğe bağlı oturumluk Spot kontrolü]
```

Uygulama giriş ekranında Microsoft seçeneği yoktur. Microsoft OAuth uygulama kullanıcısı, üyelik veya çalışma alanı oluşturmaz. Legacy kişisel/kurumsal Microsoft uygulama giriş yolları kapalıdır; eski bir ortam bayrağı onları yeniden açmaz. Keycloak veya yerel uygulama hesabı kullanılır.

Azure bağlantısı uygulama kullanıcısı, kuruluş ve oturumla sınırlıdır. Bağlantı yetkisi Microsoft'ta seçilen hesabın Azure RBAC yetkisidir. Tenant değişimi yalnız sağlayıcıdan keşfedilen dizinler için yeni izin akışı başlatır. API/gateway kimlik token'ı Azure token'ı olarak kullanılamaz.

## Hesap türü sorulmadan ilk bağlantı

Kullanıcı hesap türünü seçmez. Tek bağlantı düğmesi, dizin belirtilmemişse `/common` üzerinden yalnız `openid profile` ister. İmzalı kimlik gerçek bir Azure tenant içeriyorsa yeni state/nonce/PKCE ile o tenant üzerinde ARM yetkisine otomatik geçilir. İlk adım Azure bağlantısı sayılmaz ve onun tokenı ARM çağrısında kullanılmaz. Aynı-tenant interactive geçişinde doğrulanan Microsoft kullanıcı kimliği de sabitlenir.

Consumer kimliği Azure aboneliğinin dizinini içermez; yalnız o durumda **Azure directory domain or ID** yardımı açılır. Azure Portal → Microsoft Entra ID → Overview içindeki **Primary domain** (örnek: `example.onmicrosoft.com`) kullanılabilir; tenant GUID de kabul edilir. Bu alan Microsoft giriş e-postası değildir; e-posta alan adı otomatik tenant sayılmaz. İsteğe bağlı dizin seçimi misafir erişimi için baştan açılabilir. Microsoft sayfasında kalan realm hataları uygulamaya dönmeyebildiğinden organizations→consumers hata deneme döngüsü kullanılmaz.

Express aynı kimlik keşfini yapar; consumer sonucu `azure-directory-required` durumuyla orijinal bağlantı adını koruyarak dizin yardımı sunar. Dizinli yeniden deneme yeni OAuth denemesidir; eski kimlik tokenı veya state yeniden kullanılmaz. Mevcut hesap ve administrator handoff zaten bilinen tenant üzerinden yetkilendirilir.

Alan adı yalnız `login.microsoftonline.com` üzerindeki public OIDC metadata ile GUID'ye çözülür. Başarısız çözüm `/common` üzerinden yeniden denenmez. Dizin açıkça seçilmişse ilk istek ve code exchange çözülmüş tenant'a gider; imzalı token'ın tenant'ı, issuer/audience/nonce ve actor/org/session eşleşmesi ayrıca doğrulanır. Kullanıcının bir tenant adı yazması o dizine erişim sağlamaz. Mevcut bağlantıdan dizin değiştirme yine o bağlantının Azure'dan keşfettiği tenant'larla sınırlıdır.

`/common` ve istemcinin `AzureADandPersonalMicrosoftAccount` ayarı tek başına ARM erişimini kanıtlamaz: kaynak uygulamanın hesap kapsamı da geçerlidir. [Microsoft OIDC belgesi](https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc). Consumer ortak tenant'ı (`9188040d-6c67-4c5b-b112-36a304b66dad`) Azure aboneliğinin kaynak dizini yerine kullanılamaz. Kişisel kimlik, yetkili olduğu gerçek Azure tenant'ında oturum açmalıdır.

Microsoft giriş ekranında hesap bulunamadı yanıtı alınırsa Microsoft hesabının geçerli giriş adresi/alias'ı kontrol edilir. Sıradan bir e-posta adresine sahip olmak Microsoft hesabı oluşturmaz. Tenant seçimi yanlış yazılmış veya bulunmayan Microsoft hesabını düzeltmez. Express için ayrıca uygulama credential'ı, callback kaydı ve installer'ın gereken izinleri gerekir; tenant alanı bu ön koşulları atlamaz.

## Birden fazla adlandırılmış Azure bağlantısı

Microsoft kimliği doğrulanması tek başına Azure kaynak erişimi değildir. Azure yetkilendirmesi tamamlanınca **Azure connection name → Subscription → Resource group → Save connection** adımları görünür. Resource group listesinde tek grup veya açıkça **All visible resource groups** seçilir. Kayıtlı kapsam VM okuma ve manuel kontrol çağrılarında sunucuda uygulanır; kapsam değişince önceki enrollment temizlenir.

**Add another Microsoft account** yeni bir hesap seçme akışı açar. Aynı Azure dizinindeki hesaplar da ayrı bağlantılardır; ad ve kapsam birbirini değiştirmez. **Azure connection** listesinden geçiş yapılır; **Disconnect this connection** yalnız seçileni kaldırır. Ad/kapsam aynı uygulama oturumunda sayfa yenilenince korunur. Token süresi, logout veya API restart sonrasında yeniden bağlantı gerekir; bu akış kalıcı otomasyon bağlantısı oluşturmaz. Oturum başına en fazla 20 bağlantı tutulur.

## Dağıtım ayarları

| Ayar | Amaç |
|---|---|
| `AZURE_INTERACTIVE_ENABLED` | API/gateway etkileşimli Azure bağlantısı; uygulama girişini değiştirmez. |
| `AUTH_SSO_CLIENT_ID` | Etkileşimli bağlantıyı yapan Entra uygulaması. |
| `AUTH_SSO_CLIENT_SECRET` | Aynı uygulamanın backend sırrı; Vault `secret/idlezero-api`. Tarayıcıya, loga veya inceleme kaydına yazılmaz. |
| `AZURE_INTERACTIVE_REDIRECT_URI` | Backend Web callback: `https://<api-host>/api/mt/azure-interactive/callback`. Entra kaydıyla birebir eşleşir. |
| `AZURE_INTERACTIVE_WEB_ORIGIN` | İsteğe bağlı HTTPS SPA origin'i; path/query içermez. |
| `EXPRESS_CLIENT_ID`, `EXPRESS_CLIENT_SECRET` | Kalıcı Express otomasyon bağlantısının ayrı client-credentials sözleşmesi. Etkileşimli kullanıcı token'ının yerine kullanılamaz. |
| `EXPRESS_CODE_REDIRECT_URI`, `EXPRESS_CONSENT_REDIRECT_URI`, `EXPRESS_HANDOFF_CODE_REDIRECT_URI` | Express backend callback URI'leri. İstemci alias'ları varsa aynı client ID'yi göstermelidir. |

Compose ortamı ve Vault yüklemesi birlikte doğrulanmalıdır. `.env` varlığı veya sağlıklı eski konteyner yeterli değildir. Sırların güncel son kullanma tarihi Entra/Vault operatöründen doğrulanır; tarihsel bir kayıt güncel credential kanıtı sayılmaz.

Native API oturumu `idlezero.sid`, BFF oturumu `idlezero.gw.sid` kullanır. BFF cookie'si mevcutsa gateway doğrulaması önceliklidir; bozuk cookie başka oturuma düşmez. **Bulut callback'i anonim bir yetkilendirme istisnası değildir:** native oturum veya doğrulanmış signed gateway context üzerinden aynı actor/org/session tekrar doğrulanır; state, nonce ve PKCE kontrolleri ayrıca uygulanır. Oturum kaybı/iptal/actor değişimi yeni hesap veya üyelik üretmeden reddedilir. Native API ve gateway callback yolları ayrı ayrı test edilir.

## Entra/Azure ön koşulları

1. Uygulama kaydının desteklediği hesap türü ve tenant authority gerçek hedef hesapla uyumlu olmalıdır. Kişisel hesabın açık kaynak tenant üzerinden girişi ve guest kaynak tenant akışı gerçek kullanıcıyla canlı kabul gerektirir; `common` + ARM scope kişisel hesap desteği kanıtı değildir.
2. Backend callback URI'leri Entra Web redirect olarak birebir kayıtlı olmalıdır. Backend authorization-code + PKCE S256 kullanır; secret tarayıcıya taşınmaz.
3. Delegated ARM izinleri, tenant consent politikası ve kullanıcının abonelik/RG/VM RBAC erişimi kontrol edilir. Kalıcı Express grant için installer yetkisi ile uygulamanın runtime yetkisi ayrı sınanır.
4. API/gateway/proxy logları callback code/state, Authorization veya Cookie saklamamalıdır. Proxy log davranışı canlı ortamda ayrıca gözlenir.

## Canlı kabul — kaynak testlerinden ayrı

Bu turda gerçek Microsoft kullanıcısı, müşteri aboneliği veya VM üzerinde işlem yapılmadı. Operatör maskeli test kimliği, uygulama origin'i, kaynak tenant/abonelik/RG, izinli test VM kimliği ve başlangıç durumunu kontrollü kabul kaydında belirtir. Secret, bearer, code ve cookie kaydedilmez.

| Adım | Gerekli kanıt |
|---|---|
| Uygulama girişi | Kendi hesabıyla doğru kullanıcı/çalışma alanı; Microsoft giriş seçeneği yok. |
| Azure bağlantısı | Consent ve aynı actor bağlı callback; mevcut kullanıcı/org kimliği değişmez; abonelikler Portal ile karşılaştırılır. |
| Ad ve kaynak kapsamı | Bağlantı adı + Azure'dan gelen abonelik/RG seçilip kaydedilir; sayfa yenileme aynı bilgileri gösterir; kapsam dışı VM çağrısı reddedilir. |
| Birden fazla hesap | Aynı dizindeki iki Microsoft hesabı ayrı ad ve RG ile tutulur; geçiş doğru VM listesini getirir; birini kaldırmak diğerini etkilemez. |
| Tenant değişimi | Keşfedilmiş kaynak tenant seçilir; doğru abonelik ve VM görünür. |
| İlk VM inventory | Tam liste, boş liste dahil; kısmi/hatalı liste başarı sayılmaz. Installer RG keşfi Express runtime başarısı değildir. |
| Express kalıcı bağlantı | Grant sonrası uygulama credential'ı ile gerçek VM listeleme; kullanıcı oturumu sona erince runtime credential davranışı ayrıca kanıtlanır. |
| İzolasyon | İkinci kullanıcı/oturum bağlantıyı kullanamaz; yetkisiz kapsam, Azure 403, eksik CSRF ve oturum kaybı reddedilir. |
| Manuel Spot kontrolü | Ayrı yetkilendirilmiş VM'de enrollment → start/deallocate; kabul sonucu, audit ve sonraki instance view eşleştirilir. |
| Süre/iptal | Access token süresinde yalnız authenticated kullanımda yenileme; aynı ID/ad/kapsam korunur. Microsoft ret/iptalinde reconnect; disconnect/logout/API restart veya sekiz saatlik retention sonrasında eski ID reddedilir. Eşzamanlı yenileme tek çağrı olmalı, çıkış sırasında gelen yanıt erişimi diriltmemeli. |

Etkileşimli yol yalnız public Azure ve oturumluk manuel Spot kontrolü içindir. On-demand VM salt okunur; `managedBy` VM'lerde otomasyonla çakışan güç işlemi reddedilir. Bu yol VM oluşturmaz/silmez, RBAC grant veya scheduler kurmaz. Bearer ve yenileme credential'ı yalnız API belleğinde, actor/session'a bağlı en fazla sekiz saat tutulur; kalıcı depoya veya tarayıcıya yazılmaz. Yeni Azure yetkilendirmesi offline_access ister; Microsoft refresh sağlamaz veya reddederse açık reconnect gerekir. Yenileme Microsoft'un access ömrünü kullanır, sekiz saatlik retention'ı ileri taşımaz. API restart/retention sonunda yeni bağlantı gerekir; çoklu instance kullanımı ayrıca ele alınmalıdır. Retention içindeki reconnect aynı tid+oid ve kayıtlı kapsamı tekrar doğruladıktan sonra ID/ad/kapsamı korur. Logout/disconnect eski session binding'i geçersiz kılar, başlamış Azure işlemini geri almaz. Power POST otomatik tekrar edilmez; `202` tamamlanma kanıtı değildir, sonuç yeniden okunur.

## Geri dönüş

İki aşamalı Express isteğinde `codeRequest.purpose` additive alandır; eski purposesiz kayıt ARM isteği olarak okunur. Eski sürüme dönüşte devam eden identity-purpose denemeleri eski reader ile sürdürülmez; iptal edilip baştan başlatılır. Çalışan gateway ve şifreli oturum sözleşmesi değişmez.

Önce uyumlu API/gateway okuyucuları ve gerekli anahtarlar sabitlenir. Geri dönüş eski plaintext session yazımını, kısa logout TTL'sini veya kapanan kimlik açıklarını geri getiremez. Additive metrik/journal kayıtları korunur; kullanıcı/org veya Azure rol atamaları otomatik silinmez. Interactive bağlantıyı kapatmak bellekteki token'ların temizlenmesini gerektirir ve yapılmış VM işlemini geri almaz. [Şifreli gateway rollout/rollback ayrıntıları](runbooks/gateway-session-encryption.md).

Bağımsız Claude incelemesi kullanıcı tarafından ertelenmiştir: `REVIEW-INCOMPLETE`, 0/3 geçerli tur. Yerel testler gerçek sağlayıcı kabulünün veya bağımsız incelemenin yerine geçmez.
