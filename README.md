# J5Cam

Sistema completo y privado para convertir un **Samsung Galaxy J5 (Android 6.0.1, API 23)** en una cámara de seguridad doméstica de **video en vivo bajo demanda**, accesible desde **Safari en iPhone** y navegadores de escritorio desde cualquier lugar con internet con presupuesto **$0**.

---

## Características y principios de diseño

- **Solo video en vivo bajo demanda**: sin audio, sin grabación, sin fotografías, sin historial, sin almacenamiento de imágenes (ni en disco ni en PostgreSQL) y sin detección de movimiento.
- **Privacidad y aislamiento estrictos**: una única cuenta de propietario (sin registro público ni claves predeterminadas), un único J5 activo vinculado y un único espectador simultáneo.
- **Cámara en reposo cuando nadie mira**: el servicio en primer plano mantiene únicamente un canal ligero de señalización WSS mientras la pantalla del J5 está bloqueada. La cámara trasera se abre exclusivamente cuando el propietario autenticado pulsa **«Ver en vivo»** y se libera de inmediato al detener, cerrar la pestaña, perder conexión, cerrar sesión o revocar el dispositivo.
- **Doble modo de transmisión gratuita**:
  1. **Modo directo (primera opción)**: WebRTC P2P cifrado con servidor STUN gratuito `stun:stun.cloudflare.com:3478` (sin TURN de pago, sin SFU y sin credenciales), iniciando en `640×480` a `12 FPS` con ajuste adaptativo y codificación compatible con Safari sin asumir soporte OMX por hardware en el J5.
  2. **Modo de respaldo («Ver con calidad reducida»)**: solo se ofrece si WebRTC no logra conectar y requiere **confirmación explícita del propietario** informando del uso de cuota de Render. Envía fotogramas JPEG binarios (`320×240` a `3 FPS`) por WSS con límite estricto de `500 kbps`, descarte de fotogramas atrasados, cero acumulación en memoria y medidor de consumo en MB en tiempo real.
- **PC de casa apagada tras el despliegue**: el backend unificado (Express + WebSockets + visor web compilado) corre en un único **Web Service gratuito de Render** conectado a **PostgreSQL en Neon Free** con TLS validado, sin abrir puertos en el router doméstico.

---

## Estructura del repositorio

```text
camsecurity/
├── android/                  # App nativa Kotlin (minSdk 23, Gradle Kotlin DSL, Wrapper Windows)
│   ├── app/src/main/         # MainActivity, SurveillanceService, Keystore, TLS API 23, WebRTC y WSS
│   ├── build.gradle.kts
│   ├── settings.gradle.kts
│   └── gradlew.bat
├── server/                   # Backend Node.js + TypeScript + Express + ws + pg (Neon TLS)
│   ├── migrations/           # Migraciones SQL versionadas (001_initial_schema.sql)
│   ├── src/                  # API REST, autenticación scrypt, CSRF, canje atómico y hub WSS
│   └── tests/                # Pruebas automatizadas de seguridad, BD y señalización
├── web/                      # Visor web responsive en español (TypeScript + HTML + CSS + Vite)
│   ├── index.html
│   └── src/
├── scripts/                  # Utilidades PowerShell para Windows
│   ├── check-env.ps1         # Verifica Java, Node, SDK, ADB y ABI real del J5
│   ├── migrate.ps1           # Ejecuta migraciones SQL sin exponer DATABASE_URL
│   ├── create-owner.ps1      # Crea el propietario con contraseña oculta (SecureString)
│   ├── build-and-install-j5.ps1 # Compila APK e instala por ADB si hay un único J5
│   ├── dev.ps1               # Entorno de desarrollo local
│   └── test.ps1              # Compilación y suite completa de pruebas
├── tests/e2e/                # Pruebas E2E del visor web con Playwright
├── .env.example              # Plantilla de variables de entorno sin secretos
├── render.yaml               # Blueprint de despliegue gratuito en Render (sin secretos)
└── package.json              # Monorepo con npm workspaces (server, web)
```

---

## 1. Verificación del entorno en Windows (PowerShell)

Desde la raíz del proyecto en PowerShell:

```powershell
.\scripts\check-env.ps1
```

Requisitos en tu PC de desarrollo:
- **Node.js LTS** (`>= 20`) y **npm** (`>= 10`)
- **JDK 17** (Eclipse Temurin OpenJDK 17)
- **Android SDK Command-Line Tools** + `platform-tools` (`adb.exe`) con `ANDROID_HOME` apuntando a `%LOCALAPPDATA%\Android\Sdk`

Si conectas tu Samsung Galaxy J5 por USB con **Depuración USB** activada, `.\scripts\check-env.ps1` consultará automáticamente `adb shell getprop ro.product.cpu.abilist` y su nivel de API. En el firmware oficial Android 6.0.1 del Galaxy J5 el sistema opera en **32 bits (`armeabi-v7a`)**, por lo que el APK empaqueta explícitamente bibliotecas nativas `armeabi-v7a` (además de `arm64-v8a`) verificadas para `minSdk 23` sin usar overrides de manifiesto.

---

## 2. Comandos de desarrollo y pruebas locales

Instalar dependencias exactamente desde `package-lock.json`:

```powershell
npm ci
```

Compilar visor web (`web/dist`) y servidor (`server/dist`):

```powershell
npm run build
```

Ejecutar pruebas automatizadas (seguridad, login, vinculación atómica, expiración, no reutilización, revocación, sesiones, límite WSS y visor E2E con Playwright):

```powershell
npm test
```

Iniciar en desarrollo local (requiere `DATABASE_URL` en `.env` basado en `.env.example`):

```powershell
npm run dev
```

Iniciar en modo producción:

```powershell
npm start
```

---

## 3. Configuración paso a paso de Neon Free (PostgreSQL $0)

1. Entra en https://neon.tech y crea una cuenta gratuita (**Free Plan**, no solicita tarjeta de crédito ni aplica cobros automáticos).
2. Crea un nuevo proyecto (por ejemplo `j5cam`), motor PostgreSQL 16/17, en la región más cercana a tu servicio de Render (por ejemplo **US East (Ohio)** o **US East (N. Virginia)**).
3. En el panel de Neon, pulsa **Connect** y copia la cadena de conexión con **Pooled connection** o conexión directa asegurándote de incluir `?sslmode=require`:
   ```text
   postgresql://<usuario>:<clave>@ep-xxxx-pooler.<region>.aws.neon.tech/neondb?sslmode=require
   ```
4. **Nunca guardes esta URL en Git**.

---

## 4. Ejecutar migraciones SQL y crear el propietario desde tu PC

Sin necesidad de consola SSH de pago en Render, ejecuta las migraciones y crea tu cuenta única de propietario directamente desde PowerShell en tu PC contra la base de datos de Neon. Los scripts solicitan `DATABASE_URL` y tu contraseña con **entrada oculta (`SecureString`)** para que no queden visibles en pantalla ni en el historial de comandos:

```powershell
# 1. Compilar y aplicar migraciones SQL versionadas en Neon
.\scripts\migrate.ps1

# 2. Crear interactivamente el único usuario propietario (contraseña mín. 10 caracteres, oculta)
.\scripts\create-owner.ps1
```

---

## 5. Despliegue gratuito en Render ($0, sin abrir puertos en casa)

### Opción A: Despliegue manual desde GitHub
1. Sube este repositorio a un repositorio privado en tu cuenta de GitHub (verifica con `git status` que `.env` y `*.apk` estén excluidos por `.gitignore`).
2. Entra en https://render.com (plan gratuito sin tarjeta para Web Services gratuitos) y selecciona **New +** -> **Web Service**, conectando tu repositorio.
3. Configura los parámetros exactos:
   - **Runtime**: `Node`
   - **Plan**: `Free` ($0/mes, sin discos persistentes)
   - **Build Command**: `npm ci && npm run build`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/health`
4. En **Environment Variables**, configura:
   - `NODE_ENV` = `production`
   - `HOST` = `0.0.0.0`
   - `STUN_URL` = `stun:stun.cloudflare.com:3478`
   - `DATABASE_URL` = *(pega tu URL de Neon Free con `?sslmode=require`)*
   - `APP_ORIGIN` = `https://<nombre-de-tu-servicio>.onrender.com` *(exactamente el dominio gratuito `onrender.com` asignado por Render, sin barra final)*
5. Despliega el servicio. Una vez activo, verifica `https://<nombre-de-tu-servicio>.onrender.com/health`.

### Opción B: Usando Blueprint (`render.yaml`)
1. En Render selecciona **New +** -> **Blueprint** y elige tu repositorio.
2. Render leerá `render.yaml` (que no contiene secretos) y te pedirá completar manualmente `DATABASE_URL` y `APP_ORIGIN` antes de iniciar el primer despliegue.

### Cuotas gratuitas y comportamiento ante suspensión (Render y Neon)
- **Render Free**:
  - Incluye **750 horas de instancia al mes** (suficiente para 1 servicio todo el mes) y **100 GB/mes de ancho de banda saliente**.
  - Si no hay tráfico ni conexiones activas durante ~15 minutos, Render puede poner el contenedor en reposo; al abrir el visor web o reconectar el J5, tarda **30–50 segundos en despertar** (el visor muestra un aviso automático de arranque y la app del J5 reintenta con backoff progresivo). No uses servicios externos de ping para mantenerlo despierto.
  - En modo **WebRTC directo**, el video viaja cifrado entre el J5 y tu iPhone sin consumir los 100 GB de Render. En modo **Calidad reducida (WSS)** a `<= 500 kbps` (~3.7 MB/minuto), solo se consume ancho de banda mientras miras activamente. Si agotaras la cuota mensual de Render, Render suspende el servicio hasta el mes siguiente **sin cobrar nada**.
- **Neon Free**:
  - Incluye **0.5 GB de almacenamiento** y **100 CU-horas/mes de cómputo** (equivalentes a ~400 horas activas a 0.25 CU).
  - J5Cam solo consulta Neon al iniciar sesión, vincular/revocar o abrir una sesión WebSocket (nunca por mensaje, ping ni fotograma, y `/health` no despierta Neon), permitiendo que Neon entre en auto-suspensión tras 5 minutos de inactividad. Si se agotara la cuota mensual de cómputo, Neon pausa las consultas hasta el reinicio del ciclo mensual **sin cargos automáticos**.

---

## 6. Compilación e instalación de la aplicación Android en el Galaxy J5

Para compilar el APK de depuración desde PowerShell usando el Gradle Wrapper incluido:

```powershell
Set-Location .\android
.\gradlew.bat :app:assembleDebug
Set-Location ..
```

O usa el script automatizado que compila y, si detecta **un único J5 autorizado por USB**, lo instala con `:app:installDebug`:

```powershell
.\scripts\build-and-install-j5.ps1
```

El APK compilado queda en:
`android\app\build\outputs\apk\debug\app-debug.apk`

### Vinculación del J5
1. Abre `https://<tu-servicio>.onrender.com` en Safari (iPhone) o en tu navegador e inicia sesión con tu cuenta de propietario.
2. Pulsa **«Generar código de vinculación»** (válido por 10 minutos y de un solo uso).
3. En la app **J5Cam** del Samsung Galaxy J5:
   - Ingresa `https://<tu-servicio>.onrender.com` en **URL del servidor**.
   - Ingresa el código `XXXX-XXXX` en **Código de vinculación** y pulsa **«Vincular J5»**.
   - Si necesitas encuadrar el teléfono, activa temporalmente **«Vista previa local»** y apágala al terminar.
   - Pulsa **«Activar vigilancia»**, concede el permiso de **Cámara** (no pide micrófono ni almacenamiento) y bloquea la pantalla del J5 dejándolo conectado a su cargador.

---

## 7. Limitaciones de Android 6.0.1, Doze, Samsung TouchWiz y reinicios

Para que el Samsung Galaxy J5 mantenga la señalización disponible con la pantalla bloqueada en Android 6.0.1:

1. **Optimización de batería (Doze en Android 6.0.1)**:
   - Ve a *Ajustes -> Batería -> Uso de batería -> Más (esquina superior derecha) -> Optimizar uso de batería -> Todas las aplicaciones* y **desactiva la optimización para J5Cam**.
2. **Administrador inteligente (Smart Manager) de Samsung**:
   - En ROMs oficiales de Samsung Galaxy J5, ve a *Ajustes -> Administrador inteligente -> Batería -> Detalle (Ahorro de energía de aplicaciones)*, busca **J5Cam** y selecciona **Desactivado** para evitar que Samsung detenga el servicio en primer plano tras bloquear la pantalla.
3. **Wi-Fi activo en suspensión**:
   - Ve a *Ajustes -> Wi-Fi -> Más -> Mantener Wi-Fi activo durante suspensión* y selecciona **Siempre**.
4. **Temperatura y alimentación**:
   - Usa un cargador estable en un lugar ventilado y sin exposición directa al sol. Mientras nadie mira el directo, la cámara y el codificador están cerrados.
5. **Reinicios del teléfono**:
   - Por seguridad y control explícito desde pantalla visible, si el J5 se apaga por corte eléctrico prolongado o se reinicia, debes desbloquearlo una vez, abrir **J5Cam** y pulsar **«Activar vigilancia»** (la vinculación en Android Keystore se conserva, no necesitas volver a vincularlo).

---

## 8. Protocolo de pruebas obligatorias con el dispositivo físico real

Completa estas 9 verificaciones antes de dar por validado el despliegue doméstico:

1. **Verificar HTTPS y WSS desde Android 6 sin desactivar TLS**:
   - Vincula y activa vigilancia en el J5 contra `https://<tu-servicio>.onrender.com`. Confirma que conecta sin errores de certificado gracias al almacén PKIX combinado (`AndroidCAStore` + raíces oficiales `ISRG Root X1/X2` y `GTS Root R1..R4`).
2. **Activar vigilancia y bloquear el J5**:
   - Verifica que aparece la notificación persistente *«J5Cam — Disponible»* con el botón *«Detener vigilancia»* y bloquea la pantalla con el botón físico.
3. **Desconectar el USB y apagar la PC**:
   - Retira el cable USB de la PC, conecta el J5 a su cargador de pared y apaga completamente la PC de desarrollo.
4. **Abrir el visor en Safari usando datos móviles**:
   - En tu iPhone, **desactiva el Wi-Fi** para usar exclusivamente datos móviles 4G/5G (fuera de la red doméstica), abre Safari, inicia sesión en `https://<tu-servicio>.onrender.com` y verifica el estado *«J5 disponible (cámara en reposo)»*.
5. **Ver el directo, detenerlo y confirmar que la cámara se libera**:
   - Pulsa **«Ver en vivo»**, comprueba imagen fluida en línea (`playsinline`, sin audio), pulsa **«Detener»** y verifica que el visor indica transmisión detenida y la notificación del J5 vuelve a *«Disponible — Cámara trasera en reposo»*.
6. **Probar WebRTC directo y el respaldo WSS por separado**:
   - Comprueba primero la etiqueta *«Modo directo (WebRTC)»*. Luego prueba el modo *«Ver con calidad reducida»* (cuando una red bloquee UDP/STUN), verificando que exige tu confirmación previa, muestra el indicador *«Calidad reducida (WSS)»* y contabiliza el consumo estimado en MB.
7. **Interrumpir el Wi-Fi y verificar la recuperación**:
   - Apaga el router Wi-Fi de casa (o el Wi-Fi del J5) durante una transmisión: confirma que en < 4 segundos Safari oculta la imagen congelada mostrando el aviso de falta de fotogramas. Vuelve a encender el Wi-Fi y verifica que el J5 pasa de *«Reconectando»* a *«Disponible»* automáticamente.
8. **Reiniciar el backend y confirmar persistencia**:
   - Reinicia el servicio en Render (*Manual Deploy / Restart service*). Verifica que tras reconectar WSS tanto tu cuenta de propietario como la vinculación del J5 siguen intactas en Neon PostgreSQL.
9. **Prueba de disponibilidad de 24 horas**:
   - Deja el J5 con vigilancia activa y pantalla bloqueada durante un día completo, solicitando directos puntuales en distintas horas, y revisa que la carcasa trasera no presente calentamiento anormal en reposo ni cierres por ahorro de batería de Samsung.
