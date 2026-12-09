# Fase 0 — Análisis técnico y planificación

> Estado: **arquitectura aprobada por el propietario** (pendiente solo el
> merge de la PR). Todas las decisiones D1–D10 están resueltas (§11).

**Repositorio:** https://github.com/ayozegr05/recipe-manager (público — decisión del propietario, ver D3)
**Fecha:** 2026-12-09

---

## 0. Resumen ejecutivo

Monorepo npm con dos aplicaciones (`mobile`, `api`) y un paquete compartido
(`shared`) que actúa como fuente de verdad de contratos y validaciones (Zod).
La extracción de recetas mediante IA se implementa como **módulo aislado dentro
de la API** con una interfaz de proveedor intercambiable, no como microservicio
desplegado aparte. La importación desde redes sociales se diseña **asumiendo que
el acceso a captions es limitado**: el flujo principal es texto proporcionado por
el usuario (share intent o pegado), y los metadatos oficiales (oEmbed) actúan
como enriquecimiento cuando están disponibles.

**Todas las decisiones D1–D10 están aprobadas** (ver §11): Gemini+OpenRouter,
email `ayozegr05@gmail.com`, repo público con ruleset `protect-main`,
npm workspaces, IA como módulo aislado (puertos/adaptadores), Meta Developers
en Fase 6, producto "RecipMe", hosting Render, argon2id y biblioteca de
ingredientes global curada.

---

## 1. Propuesta de arquitectura

### 1.1 Vista general

```
┌─────────────────────────────────────────────────────────────┐
│                        MONOREPO npm                          │
│                                                              │
│  apps/mobile (Expo/RN)        apps/api (Express/TS)          │
│  ┌──────────────────┐        ┌───────────────────────────┐  │
│  │ app/ (Expo       │  HTTPS │ routes → controllers      │  │
│  │  Router)         │───────▶│   → services → models     │  │
│  │ features/        │  JSON  │ middlewares: auth, zod,   │  │
│  │ components/      │        │   errors, rate-limit      │  │
│  │ lib/             │        │ modules:                  │  │
│  └──────────────────┘        │  auth users recipes       │  │
│           │                  │  ingredients categories   │  │
│           │ usa tipos y      │  import ai-extraction     │  │
│           ▼ schemas Zod      └───────────────────────────┘  │
│  packages/shared ◄────────────────── usa mismos schemas      │
│  (DTOs, Zod, enums,                                          │
│   constantes)                        ┌──────────┐            │
│                              MongoDB │ Atlas M0 │            │
│                                      └──────────┘            │
│   externos: Cloudinary (imágenes) · Proveedor IA (OpenAI o   │
│   alternativo) · oEmbed (TikTok/IG/FB donde aplique)         │
└─────────────────────────────────────────────────────────────┘
```

### 1.2 Decisiones arquitectónicas principales

**Monorepo con npm workspaces** (sin Turborepo/Nx de momento).
Justificación: son 2 apps + 1 paquete. Los workspaces nativos cubren
instalación, scripts por workspace y versionado compartido. Turborepo añade
caché y orquestación de pipelines que aún no compensan su superficie de
configuración. Se reevaluará si los tiempos de CI lo justifican.
**Decidido: npm workspaces (D4)** — soporte más probado con Expo/EAS.

**`packages/shared` como fuente de verdad de contratos.**
Los schemas Zod viven en `shared`: la API los usa para validar entradas y el
móvil los usa para validar formularios e inferir tipos TypeScript. Esto
elimina la divergencia cliente/servidor, uno de los fallos más comunes en
proyectos full-stack. El OpenAPI se **genera desde los schemas Zod**
(`@asteasolutions/zod-to-openapi` o equivalente) en lugar de mantener un YAML
a mano: contrato siempre sincronizado con el código.

**API en capas por módulo de dominio.**
Cada módulo (`auth`, `recipes`, `categories`, `ingredients`, `import`, `ai`)
contiene `routes → controller → service → model`. Los servicios no conocen
`req/res`; los modelos Mongoose no contienen lógica de negocio. Esto da
testeabilidad directa: los servicios se testean sin levantar HTTP.

**IA como módulo aislado, no microservicio.**
El brief pide "servicio independiente". Se interpreta como **independencia de
código y contrato** (puerto/adaptador, ver §7), no necesariamente despliegue
separado. Motivo: operar un solo servicio en beta reduce coste, latencia y
complejidad (no hay auth entre servicios, ni colas, ni doble despliegue). La
interfaz permite extraerlo a proceso separado más adelante sin cambiar
consumidores. **Decidido (D5): módulo aislado dentro de la API.**

**Estado del servidor en el móvil con TanStack Query.**
Gestión de caché, revalidación, estados de carga/error y optimistic updates
sin el boilerplate de Redux. Estado global UI mínimo vía contextos (auth
session, tema). Justificación: el 90% del estado de esta app es estado de
servidor (recetas, categorías, favoritos).

---

## 2. Estructura definitiva del monorepo

```
recipe-manager/
├── apps/
│   ├── api/                          # Backend Express + TS
│   │   ├── src/
│   │   │   ├── core/                 # config env, db, logger, errores,
│   │   │   │                         # middlewares transversales
│   │   │   ├── modules/
│   │   │   │   ├── auth/             # register/login/refresh/logout/sessions
│   │   │   │   ├── users/            # perfil
│   │   │   │   ├── recipes/          # CRUD + favoritos + búsqueda
│   │   │   │   ├── categories/
│   │   │   │   ├── ingredients/      # biblioteca reutilizable
│   │   │   │   ├── import/           # adaptadores sociales + jobs
│   │   │   │   └── ai/               # puerto RecipeExtractor + providers
│   │   │   ├── openapi/              # generación OpenAPI desde Zod
│   │   │   ├── app.ts                # express app (sin listen → testeable)
│   │   │   └── server.ts             # bootstrap
│   │   ├── tests/                    # unit + integration (supertest)
│   │   └── package.json
│   ├── mobile/                       # Expo + Expo Router
│   │   ├── app/                      # rutas (file-based)
│   │   │   ├── (auth)/               # login, register
│   │   │   ├── (app)/                # tabs: home, recetario, buscar,
│   │   │   │                         #   categorías, perfil
│   │   │   ├── recipe/[id].tsx
│   │   │   ├── recipe/edit.tsx
│   │   │   ├── import/               # share/paste → revisión
│   │   │   └── settings/
│   │   ├── src/
│   │   │   ├── features/             # auth, recipes, categories, import…
│   │   │   │                         #   cada una: api.ts, hooks.ts, components/
│   │   │   ├── components/ui/        # sistema de diseño
│   │   │   └── lib/                  # api-client, secure-store, tema
│   │   └── package.json
├── packages/
│   └── shared/
│       ├── src/
│       │   ├── schemas/              # Zod: recipe, ingredient, category,
│       │   │                         #   auth, import, recipeDraft
│       │   ├── types/                # inferidos de schemas
│       │   └── constants/            # enums: dificultad, unidades, plataformas
│       └── package.json
├── docs/
│   ├── adr/                          # decisiones arquitectónicas (este doc → ADRs)
│   ├── api/                          # openapi generado (artefacto CI)
│   ├── architecture.md
│   ├── data-model.md
│   ├── roadmap.md
│   └── FASE-0.md                     # este documento
├── .github/
│   ├── workflows/ci.yml
│   └── PULL_REQUEST_TEMPLATE.md
├── .editorconfig
├── .gitignore
├── CONTRIBUTING.md
├── README.md
├── package.json                      # workspaces + scripts raíz
└── tsconfig.base.json
```

**Desviaciones respecto a la propuesta del brief:** se mantiene `apps/mobile`,
`apps/api`, `packages/shared`, `docs/`, `.github/`. No se crea
`packages/config` (eslint/tsconfig compartidos se resuelven con
`tsconfig.base.json` + eslint flat config en raíz; si crece, se extrae).

**Regla de dependencias:** `mobile` y `api` pueden depender de `shared`;
`shared` no depende de nadie; los módulos de la API solo se comunican por
servicios (nunca imports cruzados entre módulos a nivel de modelos).

---

## 3. Modelo de datos inicial

MongoDB + Mongoose. Todos los documentos llevan `createdAt`/`updatedAt`
(`timestamps: true`). Los `ObjectId` se serializan como `string` en la API.

### 3.1 `users`

| Campo | Tipo | Notas |
|---|---|---|
| `_id` | ObjectId | |
| `email` | string, unique, lowercase, idx | |
| `passwordHash` | string | argon2id (D9) |
| `displayName` | string | |
| `avatarUrl` | string? | Cloudinary |
| `locale` | string, default `"es"` | |
| `deletedAt` | Date? | baja lógica (RGPD: purga programada) |

### 3.2 `sessions` (refresh tokens)

Rotación con detección de reutilización (patrón "token family"). Cada
documento `sessions` **es una familia**: todos los refresh tokens derivados
de un mismo login rotan sobre el mismo documento, de modo que revocar el
documento = revocar la familia completa.

| Campo | Tipo | Notas |
|---|---|---|
| `_id` | ObjectId | = `sid` incluido en el access token |
| `userId` | ObjectId, idx | |
| `tokenHash` | string, idx | SHA-256 del refresh **actual** (nunca en claro) |
| `previousHashes` | `[{ hash, rotatedAt }]` | historial **acotado** (máx. 10) de hashes ya rotados — permite reconocer cualquier token anterior, no solo el inmediato |
| `rotatedAt` | Date | instante de la última rotación → base de la ventana de gracia |
| `deviceInfo` | string? | user-agent / nombre del dispositivo |
| `expiresAt` | Date, idx TTL | Mongo auto-elimina al expirar |
| `revokedAt` | Date? | logout / revocación / robo detectado |
| `revokedReason` | enum? | `logout \| user_revoked \| reuse_detected` |

### 3.3 `recipes`

| Campo | Tipo | Notas |
|---|---|---|
| `_id` | ObjectId | |
| `ownerId` | ObjectId, idx | **toda query filtra por ownerId** |
| `name` | string, required | |
| `description` | string? | |
| `photo` | `{ url, publicId }?` | Cloudinary (publicId para borrar/transformar) |
| `categories` | ObjectId[] → categories, idx | |
| `servings` | number? | comensales |
| `prepTimeMin` | number? | |
| `cookTimeMin` | number? | |
| `difficulty` | enum `easy\|medium\|hard`? | |
| `ingredients` | subdocs: `{ ingredientId?, name, quantity?, unit?, notes? }` | `ingredientId` null → texto libre aún no mapeado a biblioteca |
| `steps` | subdocs ordenados: `{ order, text, photo? }` | |
| `personalNotes` | string? | |
| `isFavorite` | bool, idx | |
| `source` | `{ type: manual\|instagram\|tiktok\|facebook\|text, url?, importJobId? }` | procedencia |
| `createdAt/updatedAt` | | |

**Índices:** `{ ownerId:1, updatedAt:-1, _id:-1 }` para **paginación estable
por cursor** (ver §4): el cursor codifica `(updatedAt, _id)` del último
elemento; como `_id` desempata, las páginas no se solapan aunque haya
inserciones o ediciones durante el scroll. Variantes por filtro frecuente:
`{ ownerId, categories, updatedAt, _id }` y
`{ ownerId, isFavorite, updatedAt, _id }`.
Búsqueda: `{ ownerId, name: "text", description: "text" }` para `?q=`.

### 3.4 `categories`

| Campo | Tipo | Notas |
|---|---|---|
| `ownerId` | ObjectId\|null, idx | `null` = categoría global predefinida (seed) |
| `name` | string | unique compuesto `(ownerId, lowername)` |
| `color`, `icon` | string? | |

Categorías iniciales globales + las que cree cada usuario (editables/borrables
solo las propias).

### 3.5 `ingredients` (biblioteca global reutilizable)

| Campo | Tipo | Notas |
|---|---|---|
| `nameNormalized` | string, unique idx | minúsculas, sin tildes |
| `displayName` | string | |
| `imageUrl`, `icon` | string? | imagen compartida → evita duplicar fotos por receta |
| `defaultUnit` | enum? | |
| `aliases` | string[] | mejora el matching de la IA |

**Decidido (D10):** catálogo **global curado** (seed + administración, no
por usuario). Las recetas guardan `ingredientId` cuando hay match y siempre
conservan `name` en claro, así una receta nunca depende de la existencia del
ingrediente; si no existe en catálogo, queda como texto libre.

### 3.6 `import_jobs` (trazabilidad IA — clave del producto)

| Campo | Tipo | Notas |
|---|---|---|
| `userId` | ObjectId, idx | |
| `platform` | enum `instagram\|tiktok\|facebook\|text` | |
| `sourceUrl` | string? | |
| `rawInput` | string | texto original — **nunca se pierde** |
| `metadata` | mixed | lo que devolvió oEmbed/adaptador |
| `status` | enum `pending\|processing\|extracted\|failed` | |
| `draft` | RecipeDraft (schema Zod) | resultado estructurado |
| `missingFields` | string[] | campos que la IA no pudo extraer |
| `provider`, `model`, `tokensUsed` | | coste/trazabilidad |
| `error` | string? | |

Cuando el usuario confirma la revisión → se crea `Recipe` con
`source.importJobId` → trazabilidad completa dato original → campos extraídos
→ receta guardada → ediciones del usuario.

### 3.7 Diagrama (texto)

```
users 1───n sessions
users 1───n recipes n───n categories (ref)   n───1 ingredients (ref por línea)
users 1───n import_jobs 1───0..1 recipes
users 1───n categories (propias)   categories globales: ownerId=null
```

### 3.8 Política de datos, retención y RGPD

- **Minimización:** solo se pide email, nombre visible y el contenido que el
  usuario crea o importa. Sin tracking de terceros.
- **Baja de cuenta (derecho de supresión):** `deletedAt` marca la baja
  (acceso bloqueado de inmediato) y un job purga a los **30 días**: usuario,
  recetas, categorías propias, sesiones, `import_jobs` e imágenes en
  Cloudinary (vía `publicId`). La ventana permite recuperación ante borrado
  accidental; pasado el plazo los datos son irrecuperables.
- **Portabilidad:** `GET /users/me/export` (JSON con recetas y datos) —
  fase posterior, ya contemplado en diseño de API.
- **Retención de importaciones:** `rawInput` se conserva **mientras exista
  la receta asociada** (trazabilidad del origen). Los `import_jobs` sin
  receta (fallidos, abandonados, drafts no confirmados) se purgan a los
  **30 días**. Borrar una receta borra también su `import_job` asociado.
- **Logs:** sin passwords, tokens ni cuerpos de petición; solo ids, códigos
  de error y metadatos no sensibles.

## 4. Diseño de los contratos API

Base: `/api/v1` · JSON · Bearer access token · errores normalizados:

```json
{ "error": { "code": "RECIPE_NOT_FOUND", "message": "...", "details": {} } }
```

Paginación por cursor estable: `?limit=&cursor=` donde el cursor codifica
`(updatedAt, _id)` del último elemento y el orden es por ese mismo par
(índice en §3.3). A diferencia de `offset`, no se desplazan páginas ante
inserciones/ediciones concurrentes. Respuesta `{ items, nextCursor }`.

### 4.1 Endpoints (v1)

| Método | Ruta | Descripción | Auth |
|---|---|---|---|
| POST | `/auth/register` | alta | pública (rate-limited) |
| POST | `/auth/login` | login → `{ accessToken, refreshToken, user }` | pública |
| POST | `/auth/refresh` | rota refresh → nuevos tokens | refresh token |
| POST | `/auth/logout` | revoca sesión actual | access |
| GET  | `/auth/sessions` | lista sesiones activas | access |
| DELETE | `/auth/sessions/:sid` | revoca una sesión concreta | access |
| GET/PATCH | `/users/me` | perfil | access |
| GET/POST | `/recipes` | lista (filtros `?q=&category=&favorite=`) / crea | access |
| GET/PATCH/DELETE | `/recipes/:id` | detalle/edición/borrado | access + owner |
| POST | `/recipes/:id/photo` | subida de imagen (multipart o signed-url) | access + owner |
| GET/POST | `/categories` · PATCH/DELETE `/categories/:id` | | access (edit solo propias) |
| GET | `/ingredients?q=` | búsqueda biblioteca | access |
| POST | `/imports` | `{ platform, url?, text? }` → `{ jobId }` | access + rate-limit estricto |
| GET | `/imports/:id` | estado + `draft` + `missingFields` | access + owner |
| POST | `/recipes/from-import/:jobId` | confirma revisión → crea receta | access + owner |

### 4.2 Reglas de contrato

- Toda entrada validada con schemas Zod de `shared` (middleware `validate(schema)`).
- Todo recurso con `ownerId` se comprueba en query, no solo por `:id`
  (`findOne({ _id, ownerId })` → 404 si no es tuyo, no 403, para no filtrar existencia).
- OpenAPI generado en CI desde los schemas → `docs/api/openapi.json` publicado
  como artefacto y servido en `/docs` (Scalar/Swagger) solo en entorno dev.

---

## 5. Estrategia de autenticación

| Elemento | Decisión |
|---|---|
| Access token | JWT HS256, **15 min**, payload `{ sub, sid, typ:"access" }` |
| Refresh token | opaco 256-bit aleatorio, **30 días**, rotación en cada uso |
| Verificación de requests | **`requireAuth` es stateless**: valida solo firma + `exp` + `typ` del JWT. **Sin consulta a Mongo por petición.** |
| Comprobación de sesión | solo en `POST /auth/refresh` y en **operaciones sensibles** (cambio de contraseña, baja de cuenta, revocar sesiones) — defensa en profundidad donde importa |
| Compromiso documentado | una revocación **no invalida** un access token ya emitido: puede seguir siendo válido durante su vida restante (≤15 min). Mitigado con TTL corto + verificación de sesión en operaciones sensibles |
| Almacenamiento servidor | solo SHA-256 de refresh tokens en `sessions` (nunca en claro) |
| Almacenamiento móvil | `expo-secure-store` (Keychain/Keystore). Nunca AsyncStorage |
| Passwords | argon2id (D9) |
| Endurecimiento API | helmet, CORS restringido, `express-rate-limit` (auth: 10/15min/IP; imports: 10/día/user), body-size limits |
| Recuperación contraseña | fase posterior: token opaco + email (resend/SES) — ya contemplado en modelo |

### 5.1 Rotación de refresh tokens (detalle)

Requisitos: detectar reutilización de **cualquier** token anterior (no solo
el último rotado), soportar refreshes concurrentes legítimos sin falsos
positivos, y revocar la familia ante robo.

**1. Rotación atómica** — una sola operación por documento:

```js
Session.findOneAndUpdate(
  { _id: sid, tokenHash: sha256(presented), revokedAt: null },
  { $set:  { tokenHash: sha256(newToken), rotatedAt: now },
    $push: { previousHashes:
      { $each: [{ hash: sha256(presented), rotatedAt: now }],
        $slice: -10 } } },
  { new: true });
```

La atomicidad a nivel de documento de MongoDB garantiza **un solo ganador**
entre peticiones concurrentes: solo la primera actualización cuyo filtro
matchea el `tokenHash` actual rota; las demás reciben `null` y pasan a
clasificarse:

**2. Clasificación del token rechazado:**

| Caso | Acción |
|---|---|
| `hash` ∈ `previousHashes`, rotado hace **< 30 s** (ventana de gracia) | Refresh concurrente legítimo (dos requests paralelos del móvil) → `409 TOKEN_ROTATED`; el cliente reintenta con su token almacenado más reciente. El móvil además aplica **single-flight** (mutex) sobre el refresh para no provocar este caso en primer lugar. |
| `hash` ∈ `previousHashes`, rotado hace **≥ 30 s** | **Reutilización real** → `revokedAt=now`, `revokedReason='reuse_detected'` → muere la familia → `401`. Tanto atacante como usuario legítimo quedan fuera — se fuerza re-login. |
| `hash` desconocido | `401` token inválido |

**3. Por qué historial y no sustituir el hash:** si solo guardáramos el hash
nuevo, un token robado hace varias rotaciones sería irreconocible — el
atacante podría presentarlo y el servidor ni siquiera podría detectarlo.
El historial acotado (`$slice: -10`) equilibra capacidad de detección y
tamaño de documento; un token anterior al historial es un caso residual
aceptado (la ventana de robo útil es reciente).

**Por qué JWT de corta duración + refresh rotatorio y no sesiones opacas
puras:** el access JWT mantiene la verificación stateless (escalabilidad);
la rotación con historial + reuse-detection mitiga el robo del refresh. El
compromiso asumido: revocación no inmediata (ventana ≤15 min).

Alternativa documentada: RS256 solo si la extracción IA se separa a otro
servicio que deba verificar tokens sin compartir el secreto.

---

## 6. Estrategia de importación desde redes sociales

### 6.1 Premisa honesta

Instagram, TikTok y Facebook **no exponen libremente las descripciones** de
publicaciones de terceros. El diseño no asume lo contrario ni usa scraping
que eluda restricciones. Jerarquía de obtención de contenido:

1. **Texto proporcionado por el usuario** (flujo principal):
   - Android **Share Intent** (recibir `text/plain` / URL compartida desde
     la app social → nuestra app). iOS: share extension equivalente.
   - Pegado de caption/descripción en pantalla de importación.
   - Entrada manual.
2. **Metadatos oficiales** (enriquecimiento, cuando existan):
   - **TikTok oEmbed**: endpoint público, devuelve título/autor/thumbnail.
     Viable hoy para vídeos públicos.
   - **Instagram oEmbed**: requiere app de Meta aprobada (Facebook Login +
     permisos). Devuelve caption. **Decidido (D6): tramitar en Fase 6.**
   - **Facebook oEmbed**: idem, más restrictivo.
   - Sin acceso → se guarda lo que haya (p.ej. solo título/thumbnail) y se
     indica claramente qué falta.
3. **Nunca**: scraping autenticado, bypass de login, automatización de
   navegador contra ToS.

### 6.2 Adaptadores

```ts
interface SocialImportAdapter {
  platform: 'instagram' | 'tiktok' | 'facebook' | 'text';
  canHandle(input: ImportInput): boolean;
  fetchMetadata(input: ImportInput): Promise<SourceMetadata>;
  // { caption?, title?, authorName?, thumbnailUrl?, canonicalUrl? }
}
```

Un adaptador por plataforma + `TextAdapter` (input directo) + detector de
plataforma por dominio de URL. Si la plataforma no ofrece caption disponible,
`fetchMetadata` devuelve lo que hay y `missingFields` incluye `"caption"` → la
UI pide el texto al usuario en lugar de simular éxito.

### 6.3 Regla de honestidad (invariante de producto)

`status = extracted` **solo** si hay texto real que procesar. Si no se
recuperó información → estado claro en UI + CTA "pega la descripción".

---

## 7. Arquitectura de integración con IA

### 7.1 Puerto y proveedores

```ts
interface RecipeExtractor {
  extract(input: ExtractionInput): Promise<ExtractionResult>;
}
interface ExtractionInput { rawText: string; sourceUrl?: string; platform?: string; }
interface ExtractionResult {
  draft: RecipeDraft;          // schema Zod compartido con mobile
  missingFields: string[];     // p.ej. ["servings","cookTimeMin"]
  provider: string; model: string; tokensUsed: number;
}
```

`AI_PROVIDER` env selecciona implementación: `gemini`, `openrouter`, `openai`,
`anthropic`, `fake` (tests/dev sin coste).

**Decidido (D1):** proveedor principal **Gemini** (API directa, tier gratuito
generoso) + **OpenRouter** como segundo provider (gateway multi-modelo, permite
cambiar de modelo y usar tiers gratuitos sin cambiar código). OpenAI/Anthropic
quedan soportadas por la misma interfaz si se necesitan en el futuro.

### 7.2 Pipeline

```
rawInput ──▶ prompt con JSON Schema ──▶ respuesta ──▶ Zod parse
   │                                                  │ ok → draft + missingFields
   │                                                  ▼ fail
   │                              1 reintento con feedback del error de validación
   │                                                  ▼ fail
   └─────────── import_job.status = failed + error legible
```

- **Structured outputs / JSON mode** del proveedor + validación Zod como red.
- El prompt instruye explícitamente: *no inventar cantidades ni pasos; lo que
  no aparezca va a `missingFields`*; cantidades ambiguas ("una pizca") se
  conservan como `unit`/`notes` textual.
- Límites: `rawText ≤ 12k chars`, timeout 30s, 1 retry, rate-limit por usuario.
- Coste: se registran `tokensUsed` por job → métrica de consumo por usuario.
- Extensibilidad futura sin romper contrato: `ExtractionInput` admite
  `audioUrl` (transcripción) e `images[]` (multimodal) como campos opcionales.

### 7.3 Revisión antes de guardar

El `draft` nunca se guarda como receta directamente: pantalla de revisión con
campos editables, `missingFields` destacados, y badge de procedencia.
La receta final conserva `source.importJobId`.

---

## 8. Estrategia de testing

| Capa | Herramienta | Qué se testea | Cuándo |
|---|---|---|---|
| shared | Jest | schemas Zod (casos válidos/inválidos) | Fase 1+ |
| api unit | Jest | servicios, extractores IA (provider `fake`), utils auth (rotación, reuse detection) | cada módulo |
| api integración | Jest + Supertest + `mongodb-memory-server` | endpoints reales: auth flow completo, CRUD con ownership (receta ajena → 404), imports | cada módulo |
| mobile | Jest + RNTL | componentes UI clave, formularios, hooks de features, pantalla de revisión | Fase 2+ |
| E2E | **Maestro** (propuesta sobre Detox: más simple con Expo) | flujos: registro→crear receta→editar; importar→revisar→guardar | Fase 10 |

Objetivo de cobertura: servicios críticos (auth, recipes, ai) ≥ 80% líneas;
resto sin umbral rígido pero tests obligatorios en cada PR de funcionalidad.
Fixtures de respuestas de IA en `tests/fixtures/` para tests deterministas.

---

## 9. GitHub y CI/CD

### 9.1 Estado actual (ya aplicado)

- Repo `ayozegr05/recipe-manager` creado y **público** (decisión D3 del
  propietario: el brief original pedía privado, se abrió para activar la
  protección de ramas gratuita).
- Identidad commits locales: `Ayoze Gómez Rosa <ayozegr05@gmail.com>`
  (decisión D2; el propietario fue avisado de que el email queda visible en
  el historial público).

### 9.2 Protección de `main` — ✅ aplicada

El plan GitHub Free no permite rulesets en repos privados; al hacerse público
se activó el ruleset **`protect-main`** (id 29124947):

- ❌ Borrado de `main` prohibido.
- ❌ Force-push / reescritura de historial prohibida.
- ✅ Todo cambio a `main` debe llegar **vía Pull Request** (pushes directos rechazados).
- ✅ Historial lineal requerido (merge por squash/rebase, sin merge commits).
- Reviews obligatorias: **0** (proyecto unipersonal; el propietario mergea sus
  propias PRs). Cuando haya colaboradores, subir a 1.
- Cuando exista el workflow de CI (Fase 1) se añadirá regla
  `required_status_checks` → merge bloqueado si fallan tests/lint/types.

### 9.3 Flujo de trabajo

- Ramas: `feature/*`, `fix/*`, `refactor/*`, `docs/*`. Nunca directo a `main`.
- Conventional Commits (`feat(api): ...`), PR por funcionalidad acotada,
  PR template con checklist (tests, types, lint, docs).
- Esta misma documentación se entrega vía PR `docs/fase-0-analisis`.

### 9.4 CI (`.github/workflows/ci.yml`) — Fase 1

```
jobs: changes → [shared, api, mobile] afectados
  por workspace afectado: npm ci → tsc --noEmit → eslint → prettier --check → jest
  api: + jest --coverage (integración con mongodb-memory-server)
  openapi: generar + diff (falla si contrato y código divergen)
```
Fase 11 añade: `eas build` (preview por PR / producción por tag) — con
aprobación previa según regla de builds.

---

## 10. Roadmap desglosado en tareas verificables

Criterio de "hecho" por tarea: tests+types+lint verdes en PR mergeada.

### Fase 1 — Monorepo e infraestructura
| # | Tarea | Verificación |
|---|---|---|
|1.1| npm workspaces + tsconfig.base + eslint/prettier root | `npm run lint` / `typecheck` verdes en raíz |
|1.2| `packages/shared` con 1 schema ejemplo | api lo importa y compila |
|1.3| `apps/api` skeleton: health endpoint + config env + logger | `GET /health` 200 + test supertest |
|1.4| `apps/mobile` skeleton Expo+Router en `apps/mobile` | arranca en Expo Go, 1 pantalla |
|1.5| CI workflow (§9.4) | PR de prueba con checks verdes |
|1.6| README, CONTRIBUTING, .env.example, .editorconfig, PR template | revisión doc |

### Fase 2 — Sistema de diseño e interfaz
2.1 tokens tema (color/tipografía/espaciado) · 2.2 componentes ui/ base
(Button, Input, Card, Tag, EmptyState, Loading) · 2.3 navegación: tabs +
stack + guards por sesión · 2.4 pantallas esqueleto de las 11 vistas ·
2.5 modo oscuro básico — *verif: RNTL de componentes + navegación manual.*

### Fase 3 — Auth y usuarios
3.1 modelo users+sessions · 3.2 register/login/refresh/logout + middleware ·
3.3 rotación + reuse detection (tests dedicados) · 3.4 rate-limit/auth + helmet ·
3.5 móvil: secure-store + auth context + pantallas login/registro ·
3.6 sesiones activas en ajustes — *verif: integración completa login→refresh→logout.*

### Fase 4 — Recetas CRUD
4.1 modelo + schemas · 4.2 endpoints CRUD + ownership · 4.3 subida foto
(Cloudinary signed) · 4.4 lista/detalles/crear/editar en móvil ·
4.5 estados loading/error/empty — *verif: CRUD E2E app contra API local.*

### Fase 5 — Categorías, favoritos, búsqueda
5.1 seed categorías + CRUD propias · 5.2 toggle favorito · 5.3 filtros +
búsqueda texto · 5.4 UI recetario/buscador/categorías.

### Fase 6 — Importación social
6.1 `import_jobs` + adaptadores + detector plataforma · 6.2 TikTok oEmbed ·
6.3 Share Intent Android (+ pegado) · 6.4 UI importación con fallbacks
honestos (§6.3) — *verif: compartir URL TikTok → metadata real; IG sin acceso
→ pide texto.*

### Fase 7 — Extracción IA
7.1 puerto + provider fake + prompt/JSON schema · 7.2 provider real +
validación Zod + retry · 7.3 límites/coste/`missingFields` · 7.4 pantalla
revisión → guardar — *verif: texto real → draft validado → receta con
trazabilidad.*

### Fase 8 — Ingredientes e imágenes
8.1 catálogo + matching/normalización · 8.2 imágenes/iconos ingredientes ·
8.3 editor de ingredientes en receta.

### Fase 9 — Lista de la compra y extras
9.1 modelo lista · 9.2 añadir desde receta (escala raciones) · 9.3 pantalla
lista · 9.4 recuperación de contraseña + email.

### Fase 10 — Calidad
10.1 cobertura crítica ≥80% · 10.2 auditoría seguridad (deps, secrets,
rate-limits) · 10.3 accesibilidad (labels, contraste, tamaños) ·
10.4 rendimiento (paginación, imágenes, cold start) · 10.5 E2E Maestro.

### Fase 11 — Despliegue y beta
11.1 despliegue API (Render/Railway — decisión) + Mongo Atlas · 11.2 envs y
secrets CI · 11.3 EAS build → APK/AAB (con aprobación) · 11.4 beta interna
Play Console · 11.5 monitorización básica (Sentry o logs estructurados).

### Fase 12 — Documentación y portfolio
12.1 README final + demo · 12.2 ADRs consolidados · 12.3 diagramas finales ·
12.4 revisión final de seguridad del repo público (auditar historial por
secretos; decidir si reescribir emails a noreply).

---

## 11. Riesgos técnicos y decisiones pendientes de aprobación

### Decisiones que necesitan respuesta

| # | Decisión | Opciones | Recomendación |
|---|---|---|---|
| D1 | Proveedor IA inicial | ✅ **Decidido: Gemini + OpenRouter** (multi-proveedor tras la interfaz) | Gemini API directa como principal; OpenRouter como gateway multi-modelo. Keys vía gestor de secretos. |
| D2 | Email en commits | ✅ **Decidido: `ayozegr05@gmail.com`** | Aplicado como identidad local del repo. Nota: si el repo se hace público, el correo quedará visible en el historial de commits (el commit inicial de docs quedó con noreply; reescribirlo requiere force-push). |
| D3 | Protección de main | ✅ **Decidido: repo público + ruleset gratis** | Ruleset `protect-main` activo (§9.2). El brief pedía privado inicialmente; el propietario decidió abrirlo. Email `gmail` queda expuesto en commits (avisado). |
| D4 | Package manager | ✅ **Decidido: npm workspaces** | Soporte más estable con Expo/EAS/RN. |
| D5 | IA: módulo en API vs servicio aparte | ✅ **Decidido: módulo aislado (puertos y adaptadores)** | Sin microservicios independientes; extraíble si el volumen lo requiere. |
| D6 | Meta Developer (oEmbed IG/FB) | ✅ **Decidido: posponer a Fase 6** | No bloquea nada antes; TikTok funciona sin ello. |
| D7 | Nombre producto | ✅ **Decidido: "RecipMe"** (provisional) | El repositorio se queda como `recipe-manager`. |
| D8 | Hosting API | ✅ **Decidido: Render como primera opción** | Pendiente de revisar costes en Fase 11. |
| D9 | Hash de contraseñas | ✅ **Decidido: argon2id** | Recomendación OWASP actual; bcrypt solo como fallback si hubiera problemas de binarios en CI. |
| D10 | Biblioteca de ingredientes | ✅ **Decidido: catálogo global curado** | El usuario referencia ingredientes existentes o deja texto libre en su receta si no existe. |

### Riesgos técnicos

1. **Acceso a captions sociales (alto, ya mitigado):** IG/FB probablemente no
   den caption sin app aprobada; incluso con ella, permisos limitados.
   Mitigación: diseño centrado en texto del usuario + honestidad de estados.
   Riesgo residual: expectativa de "pegar URL y que funcione" — gestionar en
   UX y marketing.
2. **Coste/límites IA (medio):** abuso del endpoint de imports. Mitigado con
   rate-limit por usuario, registro de tokens y límite de input. Beta: revisar
   consumo real.
3. **Secrets en el móvil (medio):** nunca incluir keys de IA ni Cloudinary
   secret en el bundle — toda llamada IA/signed upload pasa por la API.
   `EXPO_PUBLIC_*` solo para URLs públicas.
4. **Expo/RN versionado en monorepo (bajo-medio):** hoisting de npm
   workspaces puede dar conflictos con Metro. Mitigación: `nohoist`/`expo-yarn-workspaces`
   equivalente documentado en Fase 1 si aparece el problema.
5. **mongodb-memory-server en CI Windows/CI Linux:** tests de integración OK
   en CI; en local Windows puede descargar binarios — documentar fallback
   (docker compose con mongo real).
6. **RGPD:** datos mínimos, baja lógica de usuario con purga, exportación de
   datos en fase posterior; registrar en ADR.
7. **Share Intent iOS:** share extension requiere config nativa; con Expo se
   resuelve vía `expo-share-intent` + config plugin — verificar soporte en
   SDK actual en Fase 6.

---

## 12. Próximo paso

Tras el merge de esta PR (a realizar por el propietario en GitHub), comienza
**Fase 1** con la tarea 1.1 en rama `feature/monorepo-setup`.
