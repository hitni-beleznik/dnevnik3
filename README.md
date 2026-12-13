# Дневник3

**Дневник3 (Dnevnik3) — школски дневник отвореног кода.** Ознака **DEMO** је видљива на сваком екрану. Подаци једне измишљене школе, осам одељења и 200 ученика су синтетички. Код је доступан под лиценцом EUPL-1.2.

> **Важно.** Дневник3 није званични електронски дневник. Пројекат није повезан са системом esDnevnik, његовим испоручиоцем ни са Министарством просвете Републике Србије, нити га они подржавају или одобравају. Сви подаци у демо верзији и тестовима (школе, ученици, родитељи, наставници, адресе е-поште и идентификатори) су измишљени. Немојте уносити податке стварних особа у демо инсталацију.

## Покретање

Потребни су Docker и Docker Compose. За аутоматску проверу потребни су и Node.js 22, pnpm, GnuPG, OpenSSL, curl, xxd и ripgrep (`rg`).

```sh
export MAIL_LINK_KEY=$(openssl rand -hex 32)
docker compose up -d --build
./deploy/demo-links.sh
```

1. Отворите наставничку везу на уређају са подршком за приступне кључеве. Сачувајте приступни кључ и сачекајте да се учита одељење IV-1.
2. Прекините везу или покрените `docker compose stop api-staff`. Упишите час и означите два одсутна ученика. У именику отворите картицу једног од њих и упишите оцену. У панелу за синхронизацију видећете два уноса на чекању.
3. Вратите везу или покрените `docker compose start api-staff`. Оба уноса треба да добију ознаку „Послато”.
4. Отворите родитељску везу у другом профилу прегледача. За приказ одсуства и оцене изаберите Лану Лугарић у претходном кораку. На родитељском екрану можете да укључите обавештења ако прегледач подржава Web Push.
5. У „Безбедност” изаберите „Нисам ја”. Све пријаве и приступни кључеви се опозивају. Координатор издаје нову везу за приступ. Демо е-пошта стиже у Mailpit на `http://localhost:8025`.

Наставнички демо је на `http://localhost:3000`, а родитељски на `http://parent.localhost:3000`. За физичке телефоне подесите наставнички `PUBLIC_ORIGIN` и родитељски `PARENT_ORIGIN` на различите HTTPS адресе и проследите саобраћај преко TLS проксија уз очување заглавља `Host`. Приступни кључ је везан за домен. Везе за подешавање и позив важе 72 сата и користе се једном.

## Провера

```sh
pnpm install --frozen-lockfile
pnpm verify
```

Провера покреће засебан Compose пројекат, Chromium у Docker-у, интеграционе и јединичне тестове и PostgreSQL проверу у два изолована контејнера. Свако покретање Playwright профила почиње са свежом базом. Провера обухвата и враћање резервне копије, тајне у коду и веб пакету, редиговање логова, CycloneDX попис зависности и две провере рањивости зависности. Playwright снимци екрана су у `test-results/screenshots/`. Тест обавештења прима потписану и шифровану Web Push поруку локално, а затим проверава позив приказа обавештења у сервисном раднику прегледача.

```sh
docker compose down -v
```

Команда брише локалну демо базу и пратеће Docker волумене. Локална инсталација користи демонстрационе акредитиве и намењена је искључиво синтетичким подацима. За уговор базе, обавезе API-ја и поступке администрације погледајте [оперативне напомене](docs/operations.md).

[Обавештење о приватности](docs/privacy.md) описује уклањање родитељског налога и обраду података.

## Безбедност

Рањивост пријавите поверљиво, према упутству у [SECURITY.md](SECURITY.md). Немојте отварати јавни issue за безбедносни пропуст.

## Лиценца

Copyright © 2026 Balkan Bug DOO.

Дневник3 је доступан под лиценцом [European Union Public Licence v. 1.2 (EUPL-1.2)](LICENSE). Фонтови Noto Sans у `apps/web/public/fonts/` су под лиценцом SIL Open Font License 1.1 ([OFL.txt](apps/web/public/fonts/OFL.txt)).

## English

**Dnevnik3** is an open-source school register (electronic class book) for Serbian schools. The interface is in Serbian, in both Cyrillic and Latin script.

- **Not the official system.** Dnevnik3 is an independent project. It is not affiliated with, endorsed by or connected to esDnevnik, its supplier, or the Ministry of Education of the Republic of Serbia.
- **Synthetic data only.** Every school, pupil, parent, teacher, email address and identifier in the demo and the tests is made up. Do not load real personal data into a demo installation.
- **Run it.** You need Docker with Docker Compose:

  ```sh
  export MAIL_LINK_KEY=$(openssl rand -hex 32)
  docker compose up -d --build
  ./deploy/demo-links.sh
  ```

  The teacher demo runs at `http://localhost:3000`, the parent demo at `http://parent.localhost:3000`, and the demo mailbox (Mailpit) at `http://localhost:8025`. `docker compose down -v` removes the demo database and volumes. Run the full check with `pnpm install --frozen-lockfile && pnpm verify` (Node.js 22, pnpm, GnuPG, OpenSSL, curl, xxd and ripgrep required).
- **Security.** Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
- **License.** Copyright © 2026 Balkan Bug DOO. Licensed under the [EUPL-1.2](LICENSE).
