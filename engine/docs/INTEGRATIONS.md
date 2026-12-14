# Подключение CRM и телефонии к Таймкоду

Битрикс24 подключается к Таймкоду через OAuth: пользователь входит на своём портале и подтверждает доступ к статистике телефонии. Для импорта записей нужны разрешение `telephony` и право пользователя **«Просмотр статистики звонков»**. Для отображения имён сотрудников также используется `user_brief`. Для amoCRM аудиофайл должна передать подключённая АТС или сценарий автоматизации.

OAuth-приложение Bitrix24 должно быть зарегистрировано с callback `https://timecode-calls.ru/api/integrations/bitrix24/oauth/callback`. На сервере задаются `BITRIX24_CLIENT_ID` и `BITRIX24_CLIENT_SECRET`; секрет и выданные токены не передаются в браузер и сохраняются зашифрованными. После подтверждения Таймкод проверяет доступ к телефонии, а затем автоматически обновляет токены и проверяет новые записи каждые три минуты.

Таймкод предоставляет REST API для автоматической загрузки записей звонков из CRM или телефонии без ручной работы в кабинете.

---

## Что нужно для подключения

- Учётная запись в Таймкоде с ролью **владелец** или **руководитель отдела продаж** (РОП).
- URL вашего сервера Таймкода (например `https://timecode.yourcompany.ru`).
- Запись звонка в одном из форматов: **mp3, wav, ogg, amr, m4a, aac, 3gp, wma, flac, mp4, webm**.

---

## Шаг 1. Создайте API-ключ

1. Войдите в кабинет как владелец или РОП.  
2. Откройте раздел **«Интеграции»**.  
3. Введите название (например, `amoCRM` или `Битрикс`) и нажмите **«Создать ключ»**.  
4. Скопируйте ключ — он показывается **один раз** и в базе не хранится (только его хеш).  
   Ключ выглядит так: `tmk_<48 hex-символов>`.

---

## Шаг 2. Загружайте звонки через API

### POST /api/v1/calls — загрузка звонка

```
POST https://timecode-calls.ru/api/v1/calls
Authorization: Bearer tmk_<ваш_ключ>
X-Filename: razgovor_2024-01-15_Ivanov.mp3
X-CRM-Source: amocrm
X-CRM-Manager-Id: 48217
X-CRM-Call-Id: call-12345
X-Manager-Email: ivanov@company.ru        (необязательно)
Content-Type: audio/mpeg

<бинарное тело файла>
```

| Заголовок | Обязателен | Описание |
|---|---|---|
| `Authorization` | ✅ | `Bearer tmk_…` — ваш ключ |
| `X-Filename` | рекомендован | Имя файла с расширением. Используется для определения формата. |
| `X-Manager-Email` | нет | Почта менеджера из вашей компании в Таймкоде. Звонок привязывается к нему. |
| `X-External-Id` | нет | Ваш идентификатор сделки/звонка (до 200 символов). Помогает найти звонок по ID вашей CRM. |
| `X-CRM-Source` | для привязки по ID | Код CRM: например `amocrm` или `bitrix24`. Латиница, цифры, `_`, `-`. |
| `X-CRM-Manager-Id` | нет | ID сотрудника в этой CRM. При неизвестном ID запись принимается без менеджера; затем свяжите ID в кабинете. |
| `X-CRM-Call-Id` | при `X-CRM-Source` | Уникальный ID **звонка**, не сделки. Вместе с CRM и компанией защищает от повторного импорта. Допускается `X-External-Id` вместо него для совместимости. |

**Ответ 202:**
```json
{ "id": 1234, "status": "processing" }
```

Звонок поставлен в очередь. Разбор занимает от нескольких секунд до нескольких минут.

При повторной отправке того же `X-CRM-Call-Id` для той же CRM и компании сервер отвечает `200` с `{ "id": 1234, "status": "existing", "duplicate": true }` и не расходует минуты повторно. Если одновременно указаны ID и почта менеджера, но они соответствуют разным сотрудникам, сервер отвечает `409` до загрузки файла.

В разделе **«Интеграции» → «Сотрудники CRM»** владелец или РОП связывает неизвестные ID с менеджерами Таймкода. После сохранения привязка применяется к уже импортированным звонкам без менеджера и ко всем следующим звонкам с таким ID. Старый вариант передачи одной почты менеджера работает без изменений.

---

### GET /api/v1/calls/:id — статус и результат

```
GET https://timecode.yourcompany.ru/api/v1/calls/1234
Authorization: Bearer tmk_<ваш_ключ>
```

С параметром `?full=1` — включает расшифровку диалога в поле `transcript`.

**Пример ответа:**
```json
{
  "id": 1234,
  "external_id": "amocrm_lead_12345",
  "status": "done",
  "error": null,
  "filename": "razgovor.mp3",
  "created": 1705305600000,
  "manager": "Иван Иванов",
  "kind": "talk",
  "duration": 183,
  "score": 72,
  "loss_at": null,
  "findings": [
    { "code": "P1", "title": "Выявление потребности", "ok": true, "comment": "Менеджер задал 3 открытых вопроса" },
    { "code": "P3", "title": "Обработка возражений", "ok": false, "comment": "Возражение о цене не отработано" }
  ]
}
```

Поле `status`: `processing` → `done` / `error`.

---

### GET /api/v1/calls?external_id=… — поиск по вашему ID

```
GET https://timecode.yourcompany.ru/api/v1/calls?external_id=amocrm_lead_12345
Authorization: Bearer tmk_<ваш_ключ>
```

Возвращает массив `{ "calls": [...] }` — все звонки с этим `external_id`.

---

### GET /api/v1/ping — проверка ключа

```
GET https://timecode.yourcompany.ru/api/v1/ping
Authorization: Bearer tmk_<ваш_ключ>
```

Ответ: `{ "ok": true, "company_id": 5 }`.

---

## Шаг 3. Получайте результаты через вебхук (опционально)

Вместо того чтобы опрашивать `/api/v1/calls/:id`, вы можете указать URL вебхука в кабинете («Интеграции» → «Вебхук»). Таймкод пришлёт POST сразу после завершения разбора.

### Тело вебхука

```json
{
  "event": "call.done",
  "created": 1705305720000,
  "data": { /* поля как у /api/v1/calls/:id */ }
}
```

Событие `call.error` приходит, если разобрать звонок не получилось.

---

### Верификация подписи

Каждый запрос подписан HMAC-SHA256. Проверяйте подпись перед обработкой.

```
X-Timecode-Event: call.done
X-Timecode-Timestamp: 1705305720
X-Timecode-Signature: sha256=<hex>
```

**Node.js:**
```js
const crypto = require("crypto");
function verify(secret, timestamp, body, signature) {
  const expected = "sha256=" + crypto
    .createHmac("sha256", secret)
    .update(timestamp + "." + body)
    .digest("hex");
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}
```

**Python:**
```python
import hmac, hashlib
def verify(secret, timestamp, body, signature):
    expected = "sha256=" + hmac.new(
        secret.encode(), f"{timestamp}.{body}".encode(), hashlib.sha256
    ).hexdigest()
    return hmac.compare_digest(expected, signature)
```

**PHP:**
```php
function verify($secret, $timestamp, $body, $signature): bool {
    $expected = "sha256=" . hash_hmac("sha256", "$timestamp.$body", $secret);
    return hash_equals($expected, $signature);
}
```

Секрет вебхука (`whsec_…`) хранится в разделе «Интеграции» — виден только владельцу.

---

## amoCRM и телефония

amoCRM не предоставляет универсальное скачивание записей всех подключённых АТС. Для автоматической отправки звонков выберите коннектор телефонии, который может получить файл записи и ID сотрудника. Создайте API-ключ Таймкода и передайте параметры из [инструкции для коннекторов](./CRM_CONNECTORS.md). Для Битрикс24 используйте встроенное подключение на странице «Интеграции»; отдельный сценарий или серверный скрипт не требуется.

---

## Пример: curl

```bash
# Загрузка звонка
curl -X POST https://timecode.yourcompany.ru/api/v1/calls \
  -H "Authorization: Bearer tmk_КЛЮЧ" \
  -H "X-Filename: call.mp3" \
  -H "X-Manager-Email: ivanov@company.ru" \
  -H "X-External-Id: deal_777" \
  --data-binary @call.mp3

# Проверка результата
curl https://timecode.yourcompany.ru/api/v1/calls/1234 \
  -H "Authorization: Bearer tmk_КЛЮЧ"
```

---

## Пример: amoCRM (webhook → Таймкод)

В amoCRM перейдите в **Настройки → Интеграции → Webhook** и добавьте POST-уведомление при смене статуса на «Звонок совершён». В обработчике вашего сервера:

```js
// Получили вебхук от amoCRM со ссылкой на запись
const recordUrl = payload.leads.status[0]?.record_url;
if (!recordUrl) return;

const audio = await fetch(recordUrl); // скачиваем запись
const form = new FormData();
form.append("file", audio.blob(), "call.mp3");

await fetch("https://timecode.yourcompany.ru/api/v1/calls", {
  method: "POST",
  headers: {
    "Authorization": "Bearer tmk_КЛЮЧ",
    "X-Filename": "call.mp3",
    "X-Manager-Email": payload.responsible_user_email,
    "X-External-Id": "amo_" + payload.leads.status[0].id,
  },
  body: audio.arrayBuffer(),
});
```

---

## Ограничения

| | |
|---|---|
| Ключей на компанию | до 10 активных |
| Загрузок с одного ключа | 60 в 15 минут |
| Размер файла | до 500 МБ |
| Длина `X-External-Id` | до 200 символов |
| Таймаут вебхука | 10 секунд |
