# API Gateway ACB

Único punto de entrada HTTP para los componentes de Al Colegio en Bici. El gateway
traduce el contrato público a los servicios reales, propaga `Authorization` y
`x-correlation-id`, y normaliza los errores en el formato:

```json
{
  "error": {
    "code": "...",
    "message": "...",
    "correlationId": "...",
    "service": "..."
  }
}
```

## Contrato público

| Prefijo                                            | Upstream                            | Contenido                                                                                                         |
| -------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `/api/v1/auth`, `/api/v1/{guides,students,search}` | `auth` + `admin_users`              | Login, guías, estudiantes, acudientes y búsqueda de personas.                                                     |
| `/api/v1/admin/*`                                  | `admin_routes` + `admin_operations` | Colegios, rutas administrativas, matrícula, puntos de encuentro, viajes, asistencia, eventos, faltas y check-ins. |
| `/api/v1/{routes,meeting-points,imports,status}`   | `acb_path_lo` (Python)              | Rutas geográficas, puntos de encuentro, importación KMZ, validación de PE01 y reportes de estado.                 |
| `/api/v1/tracking-sessions/*`                      | `acb_gps_lo` (Go)                   | Sesiones de tracking, observaciones, posiciones, control y cierre.                                                |

Reglas de arquitectura:

- El tracking GPS pertenece **solo** al componente Go. Los routers de tracking de
  `acb_path_lo` son legado obsoleto y el gateway no los usa ni los publica.
- El GPS resuelve la geometría de una ruta llamando al gateway
  (`GPS_GATEWAY_ROUTES_PATH`, por defecto `/api/v1/routes/{route_id}`), que a su
  vez consulta a `acb_path_lo`.
- `/api/v1/routes` es siempre la ruta geográfica de Python. Las rutas
  administrativas viven bajo `/api/v1/admin/routes` para evitar colisiones.

## Alias de clientes

`presentationACB` publica dos prefijos y Nginx los reescribe así:

| Cliente        | Nginx             | Gateway                             |
| -------------- | ----------------- | ----------------------------------- |
| `/api/admin/*` | `/api/v1/admin/*` | `admin_routes` + `admin_operations` |
| `/api/geo/*`   | `/api/v1/*`       | `acb_path_lo` y `acb_gps_lo`        |

`webadminACB` llama al gateway directamente con `/api/v1/*`.

## Contratos traducidos por el gateway

Tres casos unen varios microservicios y se resuelven en orquestadores:

| Contrato público                                                                                     | Servicios                      | Traducción                                                                                                                        |
| ---------------------------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST /api/v1/admin/routes/{routeId}/students`                                                   | `admin_users` + `admin_routes` | Une el detalle del estudiante, su matrícula y sus puntos de encuentro. El alta crea el usuario, lo matricula y asigna los puntos. |
| `GET/POST /api/v1/admin/trips/{tripId}/attendance` y `GET /api/v1/admin/routes/{routeId}/attendance` | `admin_operations`             | Inicializa el padrón, guarda `01`/`00` por estudiante y normaliza el historial.                                                   |
| `GET /api/v1/admin/trips?date=`                                                                      | `admin_operations`             | Normaliza la entidad `Trip` al modelo de `presentationACB`.                                                                       |

Las rutas administrativas se identifican siempre por `routeId` numérico. El
`routeCode` se usa para mostrar y para las llamadas geográficas a `acb_path_lo`.

## Endpoints sin contrato backend

`presentationACB` conserva pantallas construidas contra un mock eliminado. Las
rutas que ningún microservicio implementa responden `501 FEATURE_UNAVAILABLE` en
lugar de `404`, para distinguir "no existe el contrato" de "ruta mal escrita":

- `zones`, `leaders`, `arrivals`.
- `trips/{id}/executors`.
- Ciclo de vida de ruta (`submit`, `approve`, `reject`, `status`, `reviewNotes`).
- `GET /status` y `GET /positions/latest`.
- `DELETE` de estudiantes y guías en `admin_users`.

Estas brechas se cierran en los microservicios, no en el gateway.

## Rate limiting

El gateway limita las solicitudes con una ventana fija (`express-rate-limit`).
Con `src/server.cluster.js` los contadores viven en el proceso primario y los
comparten todos los workers; con `src/server.js` quedan en memoria del proceso.

| Límite  | Alcance                                                     | Clave del cliente                                                                                                                               |
| ------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| General | Todas las rutas excepto `GET /api/v1/health`                | `trk:<trackingId>` para `POST .../observations`; si no, `user:<sub>` con un JWT válido (HS256, `ACB_JWT_SECRET`); si no, `ip:<ip del cliente>`. |
| Login   | `POST /api/v1/auth/login` y `POST /api/v1/admin/auth/login` | `login:<ip>:<username>`, con el usuario sin espacios y en minúsculas. Ambas rutas comparten el conteo.                                          |

La IP del cliente se toma de `X-Forwarded-For` solo cuando la conexión llega de
un proxy de confianza (`TRUST_PROXY`). Las respuestas sujetas a límite incluyen
las cabeceras `RateLimit` y `RateLimit-Policy`; al superarlo el gateway responde
`429` con `Retry-After` y:

```json
{
  "error": {
    "code": "RATE_LIMITED",
    "message": "Demasiadas solicitudes. Intenta de nuevo en 42 segundos.",
    "correlationId": "..."
  }
}
```

## Pool acotado de llamadas HTTPS

Cada proceso mantiene un pool FIFO independiente para `auth`, `users`, `routes`,
`operations`, `paths` y `gps`. Se limita la concurrencia de llamadas HTTP asíncronas,
no se crean hilos ni procesos nuevos. El clúster y HAProxy conservan su configuración.

| Variable | Predeterminado | Rango |
| --- | --- | --- |
| `ACB_POOL_CONCURRENCY` | 8 | 1–1024 llamadas activas por servicio y proceso |
| `ACB_POOL_MAX_QUEUE` | 32 | 0–10000 pendientes; 0 rechaza si no hay cupo |
| `ACB_POOL_QUEUE_TIMEOUT_MS` | 250 | 1–60000 ms de espera máxima |

Los overrides por servicio usan `ACB_POOL_<SERVICE>_<SUFFIX>`, por ejemplo
`ACB_POOL_AUTH_CONCURRENCY=4`, `ACB_POOL_PATHS_MAX_QUEUE=16` o
`ACB_POOL_GPS_QUEUE_TIMEOUT_MS=100`. Una configuración inválida impide iniciar el
proceso. Los valores iniciales son para desarrollo, no capacidad validada por carga.

Los límites son **locales a cada proceso**: el máximo teórico por backend es
concurrencia × procesos × contenedores. No existe coordinación distribuida del pool.
El aislamiento evita que las llamadas lentas a un backend ocupen cupos de otro;
no limita toda la memoria HTTP entrante ni el número de promesas de un orquestador.

El timeout existente de cada llamada incluye cola y ejecución. La espera efectiva
queda limitada también por `ACB_POOL_QUEUE_TIMEOUT_MS`. Cola llena responde `503`
con `GW_POOL_SATURATED`; espera agotada responde `503` con `GW_POOL_QUEUE_TIMEOUT`.
Ambos conservan `service`, `correlationId` y `Retry-After: 1`. Agotar el presupuesto
de llamada u orquestador responde `504`. No hay reintentos automáticos: cancelar
una llamada **no revierte escrituras** que el backend ya haya aplicado.

El cupo se conserva hasta consumir o cancelar el cuerpo de la respuesta. Al
expirar un orquestador o desconectarse el cliente, se abortan llamadas activas y
se retiran pendientes; las llamadas posteriores heredan la cancelación mediante
un contexto aislado por solicitud. Se conserva la propagación de JWT/correlación,
la verificación TLS de CA y hostname y los certificados existentes. Health no
consume cupos ni publica estadísticas. `snapshot()` del pool expone contadores
solo programáticamente; `completed` cuenta ejecuciones terminadas, incluidas fallidas.

Pruebas específicas:

```sh
node --test test/worker-pool.test.js test/worker-pool.integration.test.js
```

La integración HTTPS crea certificados efímeros en un directorio temporal y los
elimina al finalizar. Requiere OpenSSL en PATH, `OPENSSL_BIN` o la instalación
habitual de Git for Windows. No usa certificados del entorno real ni desactiva
validación TLS. La suite completa continúa siendo `npm test`.

## Circuit Breaker por servicio

Los mismos seis backends tienen circuitos independientes en memoria **por proceso**.
No comparten estado entre workers, contenedores o reinicios, ni prueban la salud de
cada réplica detrás de un balanceador. No se modifica el clúster ni HAProxy.

| Variable | Predeterminado | Rango |
| --- | --- | --- |
| `ACB_CB_FAILURE_THRESHOLD` | 5 | 1–1000 fallos para abrir |
| `ACB_CB_FAILURE_GAP_MS` | 30000 | 1–3600000 ms de separación máxima entre fallos |
| `ACB_CB_RESET_TIMEOUT_MS` | 15000 | 1–3600000 ms abierto antes de probar |
| `ACB_CB_SUCCESS_THRESHOLD` | 2 | 1–1000 éxitos de prueba para cerrar |

Overrides: `ACB_CB_<SERVICE>_<SUFFIX>`, por ejemplo
`ACB_CB_PATHS_FAILURE_THRESHOLD=3` o `ACB_CB_AUTH_RESET_TIMEOUT_MS=10000`.
Los valores inválidos impiden el inicio. Son valores iniciales de desarrollo.

- `CLOSED`: admite llamadas; errores de red/DNS/TLS, timeout de una llamada ya
  iniciada y respuestas 5xx cuentan como fallos. Un 2xx/3xx reinicia la secuencia.
  Un fallo después de la separación máxima inicia una secuencia nueva; no es una
  ventana deslizante de porcentajes. Los 4xx, incluido 429, son neutrales: no suman
  ni reinician la secuencia y conservan su respuesta original.
- `OPEN`: rechaza con `503 GW_CIRCUIT_OPEN`, `service`, `correlationId` y
  `Retry-After` igual al enfriamiento restante redondeado hacia arriba (mínimo 1).
- `HALF_OPEN`: tras el enfriamiento, permite **una sola prueba simultánea**.
  Dos éxitos consecutivos cierran con la configuración predeterminada; un fallo
  reabre por otro período completo. Un resultado neutral o cancelación libera la
  prueba sin cerrar y reinicia el contador de éxitos. Si otra prueba está activa,
  se rechaza con el mismo código y `Retry-After: 1`. No hay sondeos en segundo plano:
  las pruebas son solicitudes reales entrantes.

La comprobación previa evita consumir cola mientras está abierto; se comprueba
nuevamente al obtener cupo. Las tareas encoladas no llaman al backend si otro fallo
abrió el circuito mientras esperaban. Los permisos se adquieren después de preparar
el cuerpo local, y sus resultados se registran antes de liberar el cupo del pool.
Las llamadas activas no se cancelan solo por abrir el circuito; los resultados de
una generación anterior no pueden cambiar el estado nuevo.

Los rechazos/expiraciones del pool, timeouts sin iniciar red, cancelación externa y
cancelación del orquestador no cuentan como fallos del backend. Se conserva la
validación HTTPS y nunca se omite un error TLS para recuperar un circuito. Health
no usa circuitos ni expone sus estados; `snapshot()` es solo programático.
No hay reintentos, fallback ficticio ni repetición de escrituras rechazadas.

```sh
node --test test/circuit-breaker.test.js test/circuit-breaker.client.test.js test/worker-pool.integration.test.js
```

Las pruebas de estados usan reloj inyectado; la integración comprueba apertura,
recuperación y respuesta HTTP del Gateway usando un backend HTTPS temporal.

## Variables de entorno

| Variable                 | Descripción                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| `AUTH_SERVICE_URL`       | Origen de `acb_auth`.                                                                                    |
| `USERS_SERVICE_URL`      | Origen de `acb_admin_users`.                                                                             |
| `OPERATIONS_SERVICE_URL` | Origen de `acb_admin_operation`.                                                                         |
| `ROUTES_SERVICE_URL`     | Origen de `acb_admin_routes`.                                                                            |
| `PATHS_SERVICE_URL`      | Origen de `acb_path_lo` (Python).                                                                        |
| `GPS_SERVICE_URL`        | Origen de `acb_gps_lo` (Go).                                                                             |
| `GPS_INTERNAL_TOKEN`     | Credencial interna para control/lectura del GPS. Debe coincidir con `GPS_GATEWAY_INTERNAL_TOKEN` del Go. |
| `ACB_JWT_SECRET`         | Secreto HS256 compartido con adminACB; autoriza creación/lectura/cierre de tracking.                     |
| `GPS_POLICY_ID`          | Política que el gateway impone al crear una sesión de tracking.                                          |
| `RATE_LIMIT_WINDOW_MS`   | Duración de la ventana de rate limiting en ms (60000 por defecto).                                       |
| `RATE_LIMIT_MAX`         | Solicitudes por cliente y ventana (120 por defecto).                                                     |
| `RATE_LIMIT_LOGIN_MAX`   | Intentos de login por IP + usuario y ventana (5 por defecto).                                            |
| `TRUST_PROXY`            | Valor de `trust proxy` de Express (`loopback, linklocal, uniquelocal` por defecto).                      |
| `PORT`                   | Puerto del gateway (5062 por defecto).                                                                   |
| `API_GATEWAY_IMAGE`      | Imagen del gateway; `api-gateway:dev` por defecto para Compose local.                                   |
| `API_GATEWAY_REPLICAS`   | Copias adicionales de `api-gateway` en Compose/Swarm (1 por defecto; máximo 99).                          |

`POST /api/v1/tracking-sessions` exige un JWT de guía; el gateway reemplaza
`guide_id` con el sujeto del token y `policy_id` con `GPS_POLICY_ID`. Las
observaciones siguen autenticadas únicamente con el Bearer de sesión GPS.

El componente Go debe arrancar con `GPS_CONTROL_API_ENABLED=true` y
`GPS_READ_API_ENABLED=true` para que las rutas de tracking respondan. Sin esas
banderas, el gateway reenvía la respuesta del propio GPS indicando que la API
está deshabilitada.

Al arrancar con `src/server.js`, el proceso falla de forma explícita si falta
alguna URL de servicio. Las pruebas inyectan servicios y no exigen las variables.

## Ejecutar

```sh
cp .env.example .env   # completar GPS_INTERNAL_TOKEN
npm install
npm run dev            # lee .env
```

Con Docker:

```sh
docker network create acb-net   # una sola vez
docker compose up -d --build
```

HAProxy publica `127.0.0.1:5062` y distribuye conexiones TLS en round robin
entre la instancia base y las copias configuradas por
`API_GATEWAY_REPLICAS`. El balanceador descubre los backends por DNS y conserva
el TLS passthrough. El despliegue requiere `ACB_TLS_DIR` y un `.env` local; las
instancias del gateway se unen a `acb-net` y usan los alias DNS de los servicios
Java, Python y GPS. Configure entre 1 y 99 copias adicionales; el límite total
de destinos del balanceador es 100. El limitador de solicitudes conserva su
almacenamiento en memoria por instancia, así que los límites no se comparten
entre contenedores gateway.

### Docker Swarm HA

`docker-compose.swarm.yml` es el stack de producción separado del Compose
local. Construye y publica la imagen, crea previamente los secretos Swarm
`acb_gateway_jwt_secret` y `acb_gateway_gps_token`, y define `API_GATEWAY_IMAGE`
y `ACB_TLS_DIR` en el entorno del cliente de despliegue. El segundo secreto
debe coincidir con `GPS_GATEWAY_INTERNAL_TOKEN` del GPS; el primero debe
coincidir con el secreto JWT usado por los servicios ACB. No se cargan desde
un archivo `.env` al entorno del contenedor: el entrypoint Swarm los lee desde
secretos montados y falla explícitamente si faltan.

Guarda ambos valores en archivos protegidos fuera del workspace y crea los
secretos en el manager Swarm. La red externa `acb-net` también debe existir
como overlay y ser compartida por los servicios ACB.

```powershell
$env:API_GATEWAY_REPLICAS="1"
$env:API_GATEWAY_IMAGE="registry.example.org/acb/gateway:latest"
$env:ACB_TLS_DIR="C:\secure\acb-tls"
docker secret create acb_gateway_jwt_secret C:\secure\acb\jwt-secret.txt
docker secret create acb_gateway_gps_token C:\secure\acb\gps-internal-token.txt
docker build -t $env:API_GATEWAY_IMAGE .
docker push $env:API_GATEWAY_IMAGE
docker stack config -c .\docker-compose.swarm.yml
docker stack deploy -c .\docker-compose.swarm.yml acb-gateway
```

El stack coloca una tarea HAProxy y publica 5062 con routing mesh. Esta tarea
es un punto único de fallo: ante su caída, el servicio queda sin entrada hasta
que Swarm la reinicie o reprograme. El routing mesh permite conectar a varios
nodos, pero no replica HAProxy. `API_GATEWAY_REPLICAS` controla las tareas
adicionales del Gateway. El rate limit sigue siendo local a cada proceso y no
se comparte entre réplicas.

## Arranque completo del workspace

Con Docker Compose, OpenSSL, `keytool` (JDK) y `curl` disponibles, ubique los cinco
repositorios como carpetas hermanas en `ACB`. Desde la raíz de ese workspace:

```powershell
.\Start-ACB.ps1
```

```bash
./Start-ACB.sh
```

El comando crea los `.env` que falten sin reemplazar valores personales, prepara
una CA y certificados de desarrollo fuera de Git, conserva o crea el truststore
con una contraseña local propia, configura `ACB_TLS_DIR` para los cinco Compose,
valida la configuración, crea `acb-net` si falta, levanta los stacks en orden,
espera los contenedores y los endpoints HTTPS, y carga los datos demo. Los datos
se conservan entre arranques normales; use `-Reset`/`--reset` solo para borrar
contenedores y volúmenes.

Al terminar, compruebe `https://localhost:8443`, `https://localhost:8280` y
`https://localhost:5062/api/v1/health`. Puede usar `-PrepareOnly` o
`--prepare-only` para validar la preparación sin levantar contenedores. Si ya
existe un `truststore.p12` sin contraseña local válida, o una variable de proceso
TLS contradice un `.env`, el script se detiene y explica el conflicto sin
reemplazar certificados ni volúmenes. La ruta TLS puede cambiarse con
`-TlsDirectory` o `--tls-dir`; por defecto usa la carpeta local de datos del
usuario. Si un puerto publicado está ocupado, el arranque de ese stack falla y el
script se detiene; libere el puerto o ajústelo en el `.env` correspondiente.

## Development TLS Certificate Generation

Los scripts de `gatewayACB/scripts/` generan certificados de **desarrollo para
todo ACB**, no solo para Gateway. Requieren OpenSSL; Windows puede usar el de
Git for Windows. Para crear `truststore.p12` para Java/MySQL también se requiere
`keytool` (JDK) y `ACB_TLS_TRUSTSTORE_PASSWORD`, una contraseña local de al menos
12 caracteres. Para crear un almacén nuevo debe ser URL-safe; uno existente
con caracteres especiales se valida con su contraseña original y se codifica
para JDBC en `ACB_TLS_TRUSTSTORE_PASSWORD_URL`. No instalan dependencias ni confían automáticamente en
la CA desde el sistema o navegador.

Desde la raíz del workspace en Windows PowerShell:

```powershell
$env:ACB_TLS_DIR = Join-Path $env:LOCALAPPDATA 'ACB\tls-dev'
# Definir ACB_TLS_TRUSTSTORE_PASSWORD fuera de Git si se usará Java/MySQL.
.\gatewayACB\scripts\New-AcbTlsDevCertificates.ps1
```

Desde la raíz del workspace en Linux, macOS o WSL:

```bash
export ACB_TLS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/ACB/tls-dev"
# Definir ACB_TLS_TRUSTSTORE_PASSWORD fuera de Git si se usará Java/MySQL.
bash ./gatewayACB/scripts/new-acb-tls-dev-certificates.sh
```

Si se omite `ACB_TLS_DIR`, cada script usa la ubicación predeterminada indicada
arriba. PowerShell también acepta `-OutputDirectory`. Los scripts funcionan
desde cualquier directorio mediante sus rutas absolutas. En Git Bash para
Windows, si `/CN=` se convierte en una ruta, usar `MSYS2_ARG_CONV_EXCL=/CN=`;
esta variable no hace falta en Linux/macOS.

El inventario compartido `scripts/tls-certificates.tsv` define 16 certificados
de servicio con SAN para Web, Gateway, Python, GPS, cuatro Java, MySQL,
PostgreSQL, MongoDB, dos Redis, Web Admin, Next.js y BFF. Se emiten `ca.crt`,
`ca.key`, pares `<servicio>.crt`/`<servicio>.key`, `mongo.pem` y, con la
contraseña indicada, `truststore.p12`. Los Compose montan el material desde
`ACB_TLS_DIR`; la clave `ca.key` permanece solo en el host. Para todo ACB se
usa **una CA local por equipo**. Cada desarrollador genera la suya y no comparte
claves privadas ni certificados de producción.

Una segunda ejecución valida y reutiliza los archivos. Si falta solo el
certificado de un servicio, reutiliza su clave válida y emite un certificado
nuevo con la CA existente. Si falta la clave de la CA o un certificado/clave
existente es inconsistente, detiene la ejecución sin reemplazarlo. Comprueba
fechas, cadena, par clave/certificado, SAN y uso `serverAuth`; con contraseña,
también comprueba que el truststore contiene esa CA. Por ejemplo:

```sh
openssl verify -CAfile "$ACB_TLS_DIR/ca.crt" "$ACB_TLS_DIR/gateway.crt"
openssl x509 -in "$ACB_TLS_DIR/gateway.crt" -noout -ext subjectAltName
```

Para un arranque manual avanzado, antes de `docker compose up`, exportar `ACB_TLS_DIR`, preparar el `.env` local
de Gateway y crear `acb-net` una sola vez. Los servicios Java requieren que
`ACB_TLS_TRUSTSTORE_PASSWORD_URL` corresponda a la contraseña URL-encoded del
truststore. Para acceder desde un navegador, confiar **manualmente** en el
`ca.crt` público de ese equipo. Nunca guardar ni compartir `ca.key` o claves
de servicio en Git.

## Pruebas

```sh
npm test
```

Cubren el contrato de rutas, la separación Python/Go, los alias de geoloca, los
repositorios administrativos y la documentación OpenAPI. La documentación
interactiva queda en `/docs` y el documento en `/openapi.json` cuando
`NODE_ENV !== "production"`.
