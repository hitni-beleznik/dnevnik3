# Безбедност / Security

## Пријава рањивости

Ако пронађете безбедносни пропуст у Дневник3, пријавите га поверљиво на GitHub-у: **Security → Report a vulnerability** у репозиторијуму hitni-beleznik/dnevnik3. Немојте отварати јавни issue, pull request ни дискусију о пропусту пре него што буде исправљен.

У пријаву унесите:

- опис пропуста и могући утицај;
- кораке за понављање, по могућству на локалној демо инсталацији (`docker compose up`);
- верзију или commit на коме сте пропуст пронашли;
- да ли желите да вас поменемо када исправка буде објављена.

Пријем потврђујемо у року од 5 радних дана и обавештавамо вас о току исправке. Молимо вас да пропуст не објављујете док исправка не буде доступна, или 90 дана од пријаве, шта год наступи прво.

Тестирајте искључиво на сопственој локалној инсталацији са синтетичким подацима. Не тестирајте туђе инсталације и не приступајте подацима стварних особа.

## Reporting a vulnerability

Please report security issues privately on GitHub: **Security → Report a vulnerability** in the hitni-beleznik/dnevnik3 repository. Do not open a public issue, pull request or discussion before a fix is available.

Include a description and impact, steps to reproduce (ideally on a local `docker compose` demo), the version or commit, and whether you would like to be credited. We acknowledge reports within 5 working days and ask that you hold disclosure until a fix ships or 90 days have passed, whichever comes first. Test only against your own local installation with synthetic data.

## Supported versions

Only the latest commit on `main` receives security fixes.
