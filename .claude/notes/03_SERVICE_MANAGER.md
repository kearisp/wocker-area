# Service Manager — стандартизація запуску сервісів плагінів

Status: **план (редакція 2), нічого не реалізовано.**

## Проблема

Кожен плагін сам вирішує, коли і як створювати/запускати свої контейнери:

- `rproxy` підписується на `project:init|start|stop` вручну в конструкторі контролера
  (`appEventsService.on(...)`), решта плагінів (`pgsql`, `redis`, `mongodb`, `mariadb`, `memcached`,
  `mail`, `cron`, `storage`, `ai`, `webdriver`, `elastic`) не мають зв'язку з життєвим циклом проєкта —
  лише ручні `*:start` команди.
- Типовий `start()` у кожного плагіна — копія одного й того ж: `getContainer` → (restart → `removeContainer`)
  → `pullImage` → `createContainer` → `inspect` → `container.start()`.
- Тригерів немає: ні «запусти разом із проєктом», ні «зупини, коли ніхто не використовує».
- `ProjectConfig.services` — заглушка (`get services() { return {}; }`, порожній `addService`), хоча тип
  `ProjectConfig.Service` уже є. `ProjectController` ітерує `project.services` для `buildArgs`/`env`.

## Ціль

Розділити **«як запустити»** і **«коли запустити»**:

| Відповідальність | Хто |
|---|---|
| Як створити/запустити/зупинити контейнер (образ, volume, ngrok bulk…) | **Плагін** (driver) |
| Коли викликати start/stop, реєстр драйверів, помилка «плагін не зареєстровано» | **ServiceManager** (core) |
| Що проєкт використовує (факт прив'язки) і який саме сервіс у користувача | **Конфіг проєкта**, два шари |

## Модель даних

Тип у `ProjectConfig` (вже в коді):

```ts
type PluginService = {
    type: "plugin";
    name: string;                       // імʼя плагіна/драйвера: "pgsql"
    config?: Record<string, string>;    // специфічне для плагіна: { service: "default" }
};

type ComposeService = { type: "compose"; containerName?; buildArgs?; env?; ports?; volumes? };

type Service = PluginService | ComposeService;
```

Ключ у `services` (`services.<key>`) — псевдонім запису в межах проєкта; за замовчуванням збігається з `name`
плагіна. Це дозволяє в майбутньому два записи одного плагіна (`pgsql`, `pgsql-legacy`) — див. відкриті питання.

### Розподіл між шарами

Це головна ідея: шар `local` переносимий (лежить у git), шар `app` — машинний.

| Шар       | Файл                           | Що зберігає                                                | Приклад                                                                                        |
|-----------|--------------------------------|------------------------------------------------------------|------------------------------------------------------------------------------------------------|
| **local** | `wocker.config.json` у проєкті | лише **факт** прив'язки до плагіна                         | `"services": {"pgsql": {"type": "plugin", "name": "pgsql"}}`                                   |
| **app**   | `projects/<name>/config.json`  | **прив'язку до конкретного сервісу**, який є у користувача | `"services": {"pgsql": {"type": "plugin", "name": "pgsql", "config": {"service": "default"}}}` |

Наслідки:

- Колега клонує репозиторій: бачить, що проєкту потрібен `pgsql`, але в його машині прив'язки до сервіса нема.
  `ws start` дає зрозумілу помилку: *«Service "pgsql" is not linked. Run `ws pgsql:link <service>`»* — а не падає глибоко в плагіні.
- Різні розробники мають різні `pgsql`-сервіси (`default`, `legacy`, зовнішній) — і це не потрапляє в репозиторій.
- Злиття по ключу: `local` дає список потрібних сервісів, `app` доповнює `config`. Поле `config` з `local`
  не очікується; якщо є — `app` переважає (узгоджено з рештою геттерів `Project`: app > project).
- `Project.services` зараз повертає лише `configs.app.services` → змінити на злиття двох шарів (запис, що є
  тільки в local, лишається, з порожнім `config` = «не прив'язано»).

## Дизайн

### 1. `ServiceManager` — реєстр і запуск (`@wocker/core`, `@Injectable("SERVICE_MANAGER")`)

```ts
class ServiceManager {
    register(driver: ServiceDriver): void;       // викликає плагін при ініціалізації
    has(name: string): boolean;
    getDriver(name: string): ServiceDriver;      // нема → ServiceNotRegisteredError

    link(project: Project, name: string, config?: Record<string, string>, key = name): void;
    unlink(project: Project, key: string): void;

    startForProject(project: Project, phase: ServicePhase): Promise<void>;
    stopForProject(project: Project): Promise<void>;
    status(project?: Project): Promise<ServiceStatusRow[]>;
}
```

Реєстрація — **явна**, без сканування декораторів: плагін у своєму конструкторі/ініціалізації модуля викликає
`serviceManager.register(new PgSqlDriver(...))` (або передає інжектований driver). Це простіше за декоратор і
не залежить від призупиненого `OnModuleInit` (`90_CORE_LIFECYCLE_HOOKS_PLAN.md`). Повторна реєстрація з тим
самим `name` — помилка з обома джерелами.

Важливо: плагін має зареєструватися **до** першого `project:start`. Плагіни вантажаться динамічно в
`PluginModule`, тож реєстрація в конструкторі контролера/сервісу плагіна має відбутися при побудові DI —
перевірити на етапі 2, що провайдери плагінів інстанціюються eagerly, а не лениво при першій команді.

### 2. Driver (контракт плагіна)

```ts
interface ServiceDriver {
    readonly name: string;                       // "pgsql"
    readonly start: ServicePhase;                // "project" | "after" — коли стартувати
    readonly stop?: ServiceStopPolicy;           // "never" (default) | "project" | "unused"

    startService(ctx: ServiceContext): Promise<void>;
    stopService?(ctx: ServiceContext): Promise<void>;
    status?(ctx: ServiceContext): Promise<ServiceStatus>;
}

type ServiceContext = {
    project: Project;
    key: string;                       // ключ у services
    config: Record<string, string>;    // з app-шару, напр. { service: "default" }
    restart?: boolean;
    rebuild?: boolean;
};
```

Driver делегує у наявний `XxxService.start(config.service, restart)` — логіка контейнера лишається в плагіні
(rproxy: ngrok bulk, і т. д.).

**Тригери стандартизуються в самому драйвері** (поля `start`/`stop`), а не в конфігу проєкта: тип
`PluginService` лишається мінімальним, а поведінка одного й того ж плагіна однакова в усіх проєктах.

| `start` | Коли |
|---|---|
| `"project"` | `project:beforeStart` — до контейнера проєкта (БД/кеш/черги) |
| `"after"` | `project:afterStart` — потрібен уже запущений проєкт (tunnel/rproxy) |

| `stop` | Коли |
|---|---|
| `"never"` (default) | shared-сервіси переживають `project:stop` |
| `"project"` | зупиняти разом із проєктом |
| `"unused"` | коли жоден запущений проєкт на нього не посилається (закриває TODO в `ProxyController.onProjectStop`) |

### 3. Старт проєкта

`ProjectService.start()` (`packages/ws`):

1. після `emit("project:beforeStart")` → `serviceManager.startForProject(project, "project")`;
2. після `emit("project:afterStart")` → `... "after"`;
3. `stop()` → `stopForProject` після `emit("project:stop")`.

`startForProject`:

1. Відібрати `project.services` (злиті шари) з `type: "plugin"`, чий `driver.start === phase`.
2. Для кожного: `getDriver(name)` — **немає реєстрації → `ServiceNotRegisteredError`**:
   *«Plugin "pgsql" is not installed or did not register its service driver»*.
   Місце для майбутнього діалогу «встановити плагін?» — один `catch` у `ProjectService.start`; зараз просто помилка.
3. Немає `config` (є тільки факт у local) → помилка про `<plugin>:link` (див. вище).
4. `driver.startService(ctx)`. Дублі (`plugin + config`) в межах одного запуску дедуплікуються.
5. Порядок — порядок ключів у `services`. Явні `dependsOn` у тип не вводимо (прибрано в цій редакції); якщо
   знадобиться — додати пізніше окремо.

Помилка сервісу зупиняє старт проєкта.

Compose-записи (`type: "compose"`, а також записи без `type`) Service Manager не чіпає.

### 4. Прив'язка: команда `<plugin>:link` у кожному плагіні

Кожен плагін реалізує свою команду; ядро надає лише хелпер, що пише в потрібні шари:

```
ws pgsql:link default         # прив'язати проєкт до pgsql-сервіса "default"
ws pgsql:link --remove        # прибрати прив'язку (-r), а не окрема unlink-команда
ws redis:link cache
```

Що робить хелпер `serviceManager.link(project, "pgsql", {service: "default"})`:

1. `project.configs.project.service(key)` ← `{type: "plugin", name: "pgsql"}` (**local**, факт).
2. `project.configs.app.service(key)` ← `{type: "plugin", name: "pgsql", config: {service: "default"}}` (**app**).
3. `project.save()` (`ProjectRepository.save` уже пише обидва шари, якщо dirty).

Плагін сам: валідує, що сервіс `default` існує (`getServiceOrDefault`/пропозиція створити), і вирішує, які
`config`-ключі має його тип (`service`, пізніше можливі `database` тощо — тому `Record<string, string>`).
Команда `--remove` прибирає запис з обох шарів. Імена команд — лише `plugin:link`, без вкладених двокрапок.

Додатково (ядро, `packages/ws`): `ws services` — список прив'язок проєкта зі статусом
(`linked` / `not linked` / `plugin not installed`).

## Міграція плагінів

Пілот — **redis** (найпростіший `start`), далі по складності; кожен плагін версіонується незалежно
(1.x.x сумісні з будь-яким core 1.x.x):

1. **redis** — `RedisDriver` → `RedisService.start(config.service, restart)`, команда `redis:link`.
2. **memcached, mariadb, mongodb, pgsql, elastic** — за зразком; adminer/pgadmin-контейнери лишаються всередині `start` плагіна.
3. **mail, storage, ai, webdriver, cron** — драйвер обирає провайдера за `config`.
4. **rproxy** — найскладніший: `start: "after"`; `Provider.start(config)` та ngrok bulk лишаються в плагіні;
   прибрати ручні `appEventsService.on(...)` з конструктора контролера; `PROXY_AUTOSTART` meta → наявність
   прив'язки (`rproxy:link --provider ngrok`).

Крок на плагін: driver → `register` → `<plugin>:link` → прибрати власні event-підписки → docs (`docs-page`, en + uk).

## Етапи

1. **Core: конфіг.** Реалізувати `ProjectConfig.services` / `addService` / `service()`; `Project.services` зі
   злиттям шарів local+app. Тести: запис у кожен шар окремо, злиття, `isDirty`.
2. **Core: `ServiceManager`.** Типи `ServiceDriver`/`ServiceContext`, `register`, `getDriver`, `ServiceNotRegisteredError`,
   `link`/`unlink`. Експорт з `@wocker/core`. Перевірити eager-інстанціювання провайдерів плагінів.
3. **ws: інтеграція** в `ProjectService.start/stop` + `ws services`. Тест порядку: driver(project) → контейнер → driver(after);
   тест «нема реєстрації», «нема app-прив'язки».
4. **Пілот: redis** (driver + `redis:link`), end-to-end з `ModemMock`.
5. **Решта плагінів**, rproxy останнім.
6. **Docs** (en/uk) + changelog.

## Версіонування

`@wocker/core` + `@wocker/ws` — нова публічна поверхня (**minor**, спільна версія). Плагіни без драйвера
працюють як раніше. Плагіни — окремі bump-и після міграції. Якщо випускаємо разом із 2.x
(`99_V2_UPDATE_PLAN.md`) — окремий 1.x minor не потрібен.

## Відкриті питання

1. **Ключ vs `name`:** чи підтримуємо кілька записів одного плагіна в проєкті (потрібен окремий ключ), чи один
   плагін = один запис (тоді ключ завжди `name`, і `--remove` без аргументів)?
2. **`config` лише в app?** Чи допускаємо в local несекретні параметри, які мають їхати з репозиторієм
   (наприклад, ім'я БД проєкта)? Зараз — ні, лише факт прив'язки.
3. **Статус «linked у local, нема в app»:** жорстка помилка при `ws start` чи попередження з пропуском
   (щоб проєкт стартував без БД)? Рекомендую помилку — як і для незареєстрованого плагіна.
4. **Env-інʼєкція:** чи має driver повертати змінні (`DB_HOST`, `REDIS_URL`) для контейнера проєкта?
   Логічне розширення (`startService()` → `{env}`), але поза першою ітерацією.
5. **Рефкаунт для `stop: "unused"`:** за конфігом (хто прив'язаний) чи за фактично запущеними проєктами.
6. **Динамічне завантаження плагінів:** якщо плагін реєструється пізніше, ніж стартує проєкт, виникне хибний
   «not registered» — див. етап 2.

## Ризики

- Подвійний запуск у плагінах, що перейшли частково: driver + власна event-підписка. Прибирати підписку в тому ж PR; `start()` ідемпотентний (`getContainer` → `inspect.Running`).
- `ProjectConfig.services` зараз повертає `{}` — `ProjectController` (`build-args`, `env`) нічого не бачить; після виправлення поведінка зміниться, перевірити ці команди. Записи `type: "plugin"` не мають `buildArgs/env` — ітерація має пропускати/толерувати.
- Запис у два шари одним `link`: якщо `save()` впаде посередині, шари розійдуться (local є, app нема) — це безпечний стан («не прив'язано»), зворотний (app є, local нема) — теж не критичний; порядок запису: спочатку app, потім local.
- `@Event("project:inti")` у `ProxyController.ts:26` — опечатка, окремий баг.
- Дублювання pull/create/start між плагінами лишиться; спільний `ensureContainer` — окрема пізніша ітерація.
- Перетин із `04_CONFIG_FORMATS_PLAN.md`: обидва чіпають `ProjectConfig`. Рефактор етапу 1 того плану краще зробити до цього етапу 1.