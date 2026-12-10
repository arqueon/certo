# Verificación de credenciales externas (ecdsa-sd-2023): batería local y VoBo del interruptor

- **Tarjeta:** t_ee9062db (M1 · Ola 2) · **Repo:** `arqueon/certo` · **Rama:** `prueba/verificacion-externa-ecdsa-sd`
- **Fecha de ejecución:** 2026-12-10 (el expediente conserva el nombre de la tarjeta, 2026-12-09)
- **Alcance:** solo local, en el worktree. No se usó SSH ni se tocaron la VM UDG+ (`vm-microcredenciales`) ni `nas-btb`. El interruptor sigue **apagado** en todas las instancias.
- **Evidencia completa:** [`verificacion-externa-ecdsa-sd-2026-12-09.evidencia.md`](verificacion-externa-ecdsa-sd-2026-12-09.evidencia.md), con 122 pruebas listadas una por una.

## 1. Qué hay hoy en `certo`

| Pieza | Archivo | Qué hace |
|---|---|---|
| Interruptor | `src/backend/src/utils/external-verification/switch.ts` | `EXTERNAL_VERIFICATION_ENABLED` vale `true/1/yes/on`; cualquier otro valor, incluida una errata, lo deja apagado. Se lee en cada llamada, así que basta reiniciar el backend. |
| Puerta | `external-verification/index.ts` | Si está apagado, responde `{verified:false, code:'external_verification_disabled'}` sin hacer ninguna lectura remota. Las credenciales del DID propio siguen su camino local y no dependen del interruptor. |
| Verificador | `external-verification/verify.ts` | `@digitalcredentials/verifier-core` **2.0.0-beta.1** (versión fija). Suites: `eddsa-rdfc-2022`, `ecdsa-sd-2023` (solo pruebas *derivadas*), `ecdsa-rdfc-2019` y `Ed25519Signature2020`. Antes de verificar aplica un perfil estricto: contextos solo por URL de la lista cerrada, sin claves `@`, una sola prueba y estado solo `BitstringStatusListEntry`. |
| Cargador | `external-verification/document-loader.ts` | Los contextos JSON-LD vienen de una lista cerrada empaquetada y nunca se descargan. `did:key` se calcula localmente; `did:web` y las listas de estado declaradas se leen por `safe-fetch`. Tope de 6 documentos remotos por credencial y caché de 5 min. La lista de estado se limita a 2 MiB descomprimida. |
| Salida de red | `external-verification/safe-fetch.ts` | Solo `https` por el puerto 443. Todas las respuestas DNS deben ser IP públicas; la conexión se fija a la IP ya comprobada (contra rebinding). Hasta 3 redirecciones, cada una comprobada. 8 s en total (DNS incluido), 1 MiB de cuerpo, solo JSON. Admite 8 peticiones simultáneas y 64 en espera por proceso. |
| Endpoints afectados | `POST /api/credentials/validate` (público, `auth:false`), `POST /api/credentials/import` (autenticado) y la verificación en el portal de credenciales importadas | |

## 2. Batería nueva

Archivo: `src/backend/src/utils/__tests__/external-verification-battery.test.ts`. Corre sin red salvo el grupo G, que es opcional.

| Grupo | Casos | Resultado |
|---|---|---|
| **A · emisores externos sintéticos** (llaves nuevas generadas en cada ejecución, credencial OB3 con VC 2.0) | 4 suites × {did:key sin red, did:web con documento servido} | 8/8 verificadas. Con did:key no hubo ninguna lectura remota; con did:web solo se leyó `/.well-known/did.json`. |
| **B · negativos por suite** | firma alterada, afirmación alterada después de firmar, documento DID con la clave de otro emisor | 12/12 rechazadas con `proof: error` («Invalid signature.») |
| **C · DID inválido** | `did:ion` (método no soportado), `did:key` con multibase corrupto, `did:web` con host vacío, con path traversal o inexistente; documento con contexto fuera de la lista, con otro `id` o sin `assertionMethod` | 8/8 rechazadas sin excepción y con el motivo exacto |
| **D · SSRF** con el fetcher de producción (sin inyectar) y un **canario TCP** real en 127.0.0.1 | did:web hacia 127.0.0.1:puerto, localhost:puerto, 10/8, 192.168/16, 169.254.169.254, **100.107.89.3 (CGNAT/Tailscale)**, `[::1]`, `[::ffff:7f00:1]`, `.internal`, `.local` y una etiqueta sola; lista de estado en `https://10.0.0.8`; nombre público que resuelve a 192.168.0.20 | Todas bloqueadas antes de conectar: **0 conexiones al canario** y `fetch` global sin llamar |
| **E · timeouts** | servidor que acepta y nunca responde (plazo de 400 ms); DNS que nunca contesta (300 ms) | Fallan limpio con «timed out» en menos de 0.5 s, sin colgar la petición |
| **F · interruptor** | sin definir, `false`, errata `ture`, `true`, `on`; mismas 4 suites con did:web, más el vector fijo OB3 ecdsa-sd | Apagado: `code: external_verification_disabled` y **0 lecturas remotas**. Encendido: 4/4 verificadas, con exactamente 1 lectura por credencial. |
| **G · red real** (`CERTO_LIVE_NET=1`, desde esta máquina) | GET real de `https://www.w3.org/ns/credentials/v2`; `localtest.me` (DNS público que apunta a loopback); did:web con un dominio inexistente | Salida HTTPS correcta; `localtest.me` → `blocked_address`; el dominio inexistente falla limpio por DNS |

Las suites que ya existían (`external-verification.test.ts`, `external-verification-switch.test.ts` y `safe-fetch.test.ts`) cubren además lo siguiente: vectores W3C `vc-di-ecdsa` (las pruebas *base* se rechazan; en la *derivada* la firma es válida, pero el emisor no controla la clave, así que se rechaza), revocación Bitstring, bomba gzip, presupuesto de lecturas, perfil estricto y JWS heredado.

**Ejecución:**

```text
npx jest  (backend completo)                     → 54 suites, 539 ok, 3 omitidas (grupo G), 0 fallidas
CERTO_LIVE_NET=1 npx jest external-verification* safe-fetch → 122/122 ok
```

Cómo reproducir: `cd src/backend && npx jest src/utils/__tests__/external-verification-battery` (añade `CERTO_LIVE_NET=1` para el grupo G).

**Límite de la evidencia:** no conseguimos **ninguna credencial real de un emisor externo en producción** que use `ecdsa-sd-2023` con un did:web resoluble. Lo «real» que se probó son los vectores publicados por la W3C y la salida HTTPS y el DNS de esta máquina. Antes de anunciar compatibilidad conviene probar con una muestra real (por ejemplo, de una cartera o un emisor DCC).

## 3. Requisitos de salida HTTPS para encender el interruptor

Con el interruptor encendido, el backend de Certo (contenedor `mc-certo-backend` en la VM y el equivalente en nas-btb) abre conexiones **salientes** hacia hosts elegidos por la credencial:

1. **TCP 443 saliente a Internet (IPv4, e IPv6 si la VM lo tiene) desde el contenedor del backend.** No hay lista blanca posible de destinos: son los dominios `did:web` de cada emisor y sus URL de listas de estado.
2. **DNS público resoluble desde el contenedor.** Si el DNS interno de la UdeG resuelve dominios públicos a IP privadas (split-horizon), esas verificaciones se bloquearán, y es el comportamiento correcto.
3. **Sin proxy obligatorio.** `safe-fetch` conecta directo con `node:https` y **no lee `HTTPS_PROXY`**. Si la salida de la VM UDG+ solo funciona a través de un proxy institucional, la verificación externa fallará con «could not be reached» y habría que adaptar el código.
4. **Sin inspección TLS (MITM) del Fortinet**, o con su CA cargada mediante `NODE_EXTRA_CA_CERTS`. Por lo registrado, el Fortinet de la UdeG intercepta tráfico (por ejemplo, el plano de control de Tailscale). Si inspecciona TLS, todas las lecturas fallarán por certificado.
5. **Reglas `DOCKER-USER` de la VM** (endurecimiento del 9 de noviembre de 2026): hay que confirmar que permiten la salida 443 de la red de S2 (Certo). Las reglas del Fortinet las configura UDGPlus.
6. **nas-btb (Potencia Común / certo-trama):** son los mismos requisitos 1 a 4. Además, la red de casa no debe redirigir el DNS público a la LAN. La propagación a `certo-trama` va por PR aparte, según AGENTS.md.

Comprobación no invasiva propuesta, **a ejecutar solo con VoBo y por quien opera la VM**: desde el contenedor del backend, `node -e "fetch('https://www.w3.org/ns/credentials/v2').then(r=>console.log(r.status))"` y una resolución DNS de un dominio público. No requiere encender el interruptor.

## 4. Riesgos

| Riesgo | Mitigación actual | Pendiente / recomendación |
|---|---|---|
| **Amplificación:** `/api/credentials/validate` es público y **no tiene límite de tasa por defecto**. Cada petición puede provocar hasta 6 lecturas salientes hacia hosts públicos elegidos por quien llama. | Tope de 8 peticiones simultáneas y 64 en espera por proceso, caché de 5 min, 8 s y 1 MiB por lectura | Añadir `RATE_LIMIT_PATHS=/api/credentials/validate,/api/credentials/import` al encender |
| SSRF hacia la red interna (OpenBao, Keycloak, PostgreSQL, Tailscale) | Filtro por IP después de DNS, conexión fijada a la IP comprobada, redirecciones revisadas; probado en D y G | Ninguno en el código |
| `verifier-core` es **beta** (2.0.0-beta.1) | Versión fija y perfil estricto previo | Revisar el changelog antes de cada actualización y volver a correr esta batería |
| Proxy o inspección TLS institucional | — | Ver §3.3 y §3.4: confirmarlo con UDGPlus antes de encender |
| Falsos «no verificada» si el emisor externo cae o su lista de estado no responde | Respuesta clara con `reason: unavailable` y sin error 500 | Comunicarlo en la UI como «no se pudo comprobar», no como «falsa» |
| Las pruebas *base* de ecdsa-sd-2023 no se pueden verificar por diseño | Mensaje explícito: hay que presentar la derivada | Documentarlo para quien importe credenciales |

## 5. Preguntas para VoBo

:::question
¿Autorizas encender `EXTERNAL_VERIFICATION_ENABLED` en la VM UDG+ (vm-microcredenciales)?

El código y la batería están listos (122/122 en local). Siguen sin confirmar la salida 443, el proxy y la inspección TLS de la VM. Encenderlo solo requiere cambiar el `.env` del backend y recrear `mc-certo-backend`, y se revierte igual.

- [ ] No por ahora — mantener apagado; primero la comprobación de salida (§3) con VoBo aparte
- [ ] Comprobar salida primero y encender después — un agente corre solo la prueba de `fetch` desde el contenedor; si sale bien, enciende con `RATE_LIMIT_PATHS` y vuelve a pedir VoBo antes de recrear
- [ ] Encender ya en la VM — cambiar el `.env`, añadir `RATE_LIMIT_PATHS` y recrear solo `mc-certo-backend`, con respaldo de `.env` y reversión documentada

Recommended: Comprobar salida primero y encender después — un agente corre solo la prueba de `fetch` desde el contenedor; si sale bien, enciende con `RATE_LIMIT_PATHS` y vuelve a pedir VoBo antes de recrear
:::

:::question
¿Y en nas-btb (Potencia Común, certo-trama)?

- [ ] Mantener apagado en nas-btb — hasta propagar la rama a certo-trama por PR y repetir la batería allí
- [ ] Propagar y encender en nas-btb — PR a certo-trama, batería verde y encender con VoBo de su repo coordinador

Recommended: Mantener apagado en nas-btb — hasta propagar la rama a certo-trama por PR y repetir la batería allí
:::

:::question
¿Limitamos la tasa de `/api/credentials/validate` e `/import` al encender?

- [ ] Sí, con `RATE_LIMIT_PATHS` — 50 peticiones por IP cada 15 min (valor por defecto), solo configuración y sin cambiar código
- [ ] Sí, con un límite propio más estricto en código — PR aparte en certo con un tope específico para verificación externa
- [ ] No — confiar solo en el tope de concurrencia (8 simultáneas y 64 en espera)

Recommended: Sí, con `RATE_LIMIT_PATHS` — 50 peticiones por IP cada 15 min (valor por defecto), solo configuración y sin cambiar código
:::

:::question
¿Pedimos a UDGPlus que confirme la salida HTTPS de la VM (proxy o inspección TLS del Fortinet)?

- [ ] Sí — redactar la solicitud (443 saliente sin inspección TLS o con su CA, DNS público) para que Rubén la envíe
- [ ] No hace falta — Rubén ya conoce la política de salida de la VM y lo indicará en la respuesta

Recommended: Sí — redactar la solicitud (443 saliente sin inspección TLS o con su CA, DNS público) para que Rubén la envíe
:::

:::question-text
¿Tienes alguna credencial real de un emisor externo (ecdsa-sd-2023 o eddsa) que quieras usar como vector de aceptación? Indica la ruta o la fuente; no pegues datos personales.
:::

:::question
¿Fusionamos este PR (solo pruebas y este informe, sin cambios de comportamiento) en `main` de certo?

- [ ] Fusionar — el PR solo añade la batería y el informe; no hay despliegue
- [ ] Esperar — revisar primero el PR en GitHub

Recommended: Fusionar — el PR solo añade la batería y el informe; no hay despliegue
:::
