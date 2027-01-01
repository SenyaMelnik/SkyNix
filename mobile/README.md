# SkyNix для Android 27.0.0

Код версии 270000. Идентификатор приложения `work.skynix.app.mobile`. Android SDK на компьютере владельца не требуется. GitHub Actions собирает APK из того же тега, который указан при запуске. Для обновления установленного приложения нужен прежний ключ подписи.

## Сборка

1. Проверьте в GitHub, в Settings → Secrets and variables → Actions, четыре существующих секрета подписи. Это `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` и `ANDROID_KEY_PASSWORD`. Не заменяйте рабочий ключ новым.
2. Убедитесь, что в теге `v27.0.0` находятся актуальные `index.html`, `assets`, `mobile` с package-lock.json и `.github/workflows/android.yml`. Воркеры должны быть обновлены до выхода приложения.
3. При публикации релиза запускается Android APK. Для повторной сборки существующего релиза выберите Actions → Android APK → Run workflow и укажите `v27.0.0`. Этот процесс добавит подписанный `SkyNix-Android-27.0.0.apk` в релиз. Не запускайте его для чернового теста без намерения выложить APK.

## Фоновые уведомления

Для работы без push пропустите этот раздел. Без конфигурации Firebase приложение по-прежнему собирается. Уведомления внутри приложения доступны, но получение новых событий при закрытом приложении не гарантируется.

1. В [Firebase Console](https://console.firebase.google.com/) добавьте Android-приложение с точным идентификатором `work.skynix.app.mobile`. Скачайте google-services.json. Убедитесь, что включён Firebase Cloud Messaging API HTTP v1.
2. Кодируйте этот файл в Base64 локально. В PowerShell из папки с файлом выполните `[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path .\google-services.json).Path)) | Set-Clipboard`. Вставьте результат в GitHub Actions Secret с именем `GOOGLE_SERVICES_BASE64`. Для тестовой сборки без GitHub файл кладут в mobile перед запуском build-www.js и patch-android.js.
3. В Cloudflare, у сервиса discord, добавьте секрет `FCM_SERVICE_ACCOUNT` с JSON служебного аккаунта этого же проекта, имеющего право отправлять FCM. Это отдельный приватный ключ. Его нельзя помещать в приложение, в репозиторий или в чат.
4. Задайте одинаковый случайный секрет `PUSH_KEY` у discord, builds и skynix-moderation. Подключите Service binding с именем `DISCORD` на discord у builds и skynix-moderation. Заново разверните воркеры. Для уведомлений о модерации и новостей, опубликованных через Discord-воркер, достаточно настройки самого discord.
5. Соберите APK с настройками из шагов выше. Войдите в SkyNix, откройте «Настройки» → «Уведомления», выберите «Включить» и разрешите уведомления Android. Категории можно менять независимо. Проверьте тестовую новость с выключенным экраном и переход в центр уведомлений по нажатию.

В KV NOTIFY_KV регистрации хранятся отдельно для каждого устройства с ограниченным сроком действия. Рассылка идёт на устройства по категориям и группам, без текста наказаний и имён на экране блокировки. Уведомления о сборках относятся к каталогу. Публикации напрямую в каналах вне приложения не запускают этот механизм. Для большой аудитории учитывайте лимиты запросов и времени выполнения Workers, рассылка выполняется без очереди.

## Локальная проверка интерфейса

В папке mobile выполните `npm ci`, затем `npm run build:www`. Скрипт берёт общий index.html и добавляет src/mobile-bridge.js. Сгенерированные www, android и node_modules не добавляются в Git.

Документация по [Capacitor Push Notifications](https://capacitorjs.com/docs/v6/apis/push-notifications) и [авторизации FCM](https://firebase.google.com/docs/cloud-messaging/auth-server).
