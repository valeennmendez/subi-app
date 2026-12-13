# Especificación de Proyecto: Subi — Plataforma de Carpooling (MVP)

## 0. Cómo trabajar en este proyecto (leer primero)

El desarrollador es estudiante de Sistemas y usa este proyecto para aprender y como parte de su portafolio. Necesita **entender cada parte del código**, no solo que funcione.

- **Siempre plan primero:** antes de modificar archivos, mostrá un plan con los archivos que vas a crear o tocar y qué cambia en cada uno. Esperá mi confirmación.
- **Tareas chicas:** una funcionalidad por vez. Si una tarea es muy grande, proponé partirla.
- **Código simple y legible:** preferí soluciones claras antes que abstracciones complejas. Comentá solo lo que no sea evidente.
- **Explicá lo que hacés:** al terminar cada tarea, explicame el flujo paso a paso y las decisiones que tomaste (y qué alternativas descartaste).
- **Pasos de prueba:** al terminar cada tarea, dame una lista de pasos para probarla a mano, incluyendo casos de error.
- **No avances de fase** hasta que la anterior esté probada y aprobada por mí.

Las reglas de Git, seguridad y comandos peligrosos están en `AGENTS.md` (en la raíz del repositorio) y se aplican siempre.

## 1. Resumen del Proyecto

- **Qué es:** Una plataforma web centralizada de carpooling para viajes de larga distancia.
- **Problema que resuelve:** Conecta a conductores que tienen asientos vacíos con pasajeros que necesitan viajar. Reemplaza la coordinación fragmentada en redes sociales con un sistema seguro y organizado.
- **Flujo principal:** Los conductores publican viajes (origen, destino, fecha, asientos, precio). Los pasajeros buscan, eligen sus asientos y abonan una seña del 15% a través de MercadoPago para confirmar la reserva. El inventario se actualiza en tiempo real. El resto del viaje se paga al conductor directamente, **fuera de la aplicación**.

## 2. Stack Tecnológico Estricto

- **Frontend:** React (JavaScript puro, sin TypeScript).
- **Backend:** Node.js con Express (JavaScript puro).
- **Base de Datos:** PostgreSQL, corriendo en un contenedor de **Docker** local (con `docker-compose.yml`). No se usan servicios de base de datos en la nube en esta etapa.
- **Autenticación:** **Propia, con JWT** (ver sección 7). No usar Supabase ni ningún servicio externo de autenticación.
- **Pagos (Señas):** API de MercadoPago con **Checkout Pro** (preferencia + redirección) para cobrar el 15% del valor total, probado con el entorno **sandbox**. La preferencia se crea y el pago se consulta con la API HTTP de MercadoPago usando `fetch` nativo; el paquete oficial `mercadopago` (versión exacta, fijada en `backend/package.json`) se usa solo para validar la firma de los webhooks. No se usa la API directa de pagos para cobrar.
- **Estilos:** Tailwind CSS con componentes limpios y accesibles (ej. Shadcn UI o similar adaptado a React).

## 3. Funcionalidades del MVP

- **Autenticación:** Registro, inicio de sesión y cierre de sesión con JWT propio. Un mismo usuario puede ser conductor o pasajero.
- **Módulo de Conductor:**
  - Crear un viaje (Origen, Destino, Fecha/Hora, Asientos totales, Precio total por asiento).
  - Ver el listado de sus viajes y los pasajeros que han reservado.
- **Módulo de Pasajero:**
  - Buscador de viajes por ciudad y fecha.
  - Flujo de reserva: Al confirmar, el backend calcula el 15% del total, descuenta los asientos y, cuando la preferencia de pago se crea bien, responde **201** con `{ booking, payment_url }` (`payment_url` al nivel superior); el frontend redirige al pasajero a `payment_url`. El `booking` incluye `deposit_amount` (el monto de la seña) pero no `payment_id` ni `preference_id`.
  - Un pasajero tiene a lo sumo una reserva activa por viaje (`pending` o `confirmed`), y puede reservar varios asientos en esa única reserva. Las reservas `expired` y `cancelled_by_passenger` no cuentan para ese límite.
  - Ver sus reservas ("Mis reservas").
  - Consultar una reserva propia: `GET /api/bookings/:id` responde **200** con `{ booking }` (la reserva y el viaje: origen, destino, fecha/hora de salida, precio por asiento y estado). Solo la puede consultar el pasajero dueño.
  - Saber si ya tiene una reserva activa en un viaje: `GET /api/trips/:id/my-booking` (`:id` es el id del viaje) responde **200** con `{ booking }`, con la misma forma que `GET /api/bookings/:id`, o **200** con `{ booking: null }` si no tiene una reserva `pending` o `confirmed`; está pensado para que el detalle del viaje no ofrezca reservar de nuevo.
- **Sistema de Cancelaciones y Señas:**
  - Si un pasajero cancela su reserva, los asientos vuelven a estar disponibles automáticamente.
  - Una reserva `pending` que no se paga dentro del plazo (20 minutos inicialmente) pasa a `expired` (no pagó a tiempo), distinto de `cancelled_by_passenger`, y libera sus asientos. El booking no se borra: queda como registro para auditoría. También se usa `expired` cuando falla la creación de la preferencia de pago al reservar (ver sección 6).
  - La seña no es reembolsable.
- **Sistema de Calificaciones:**
  - Al finalizar un viaje, el pasajero puede calificar al conductor (1 a 5 estrellas) y dejar una reseña breve, lo cual afectará el promedio público del conductor.

### Fuera de alcance del MVP (no implementar)

Chat entre usuarios, notificaciones por email o push, reembolsos, panel de administración, pagos del viaje completo dentro de la app, mapas o geolocalización.

## 4. Modelos de Datos (PostgreSQL)

- **users**
  - `id` (UUID, PK, `DEFAULT gen_random_uuid()`)
  - `email` (VARCHAR, UNIQUE, NOT NULL)
  - `password_hash` (VARCHAR, NOT NULL — nunca se devuelve en ninguna respuesta de la API)
  - `name` (VARCHAR, NOT NULL)
  - `phone` (VARCHAR, NOT NULL — vital para contacto post-pago; se pide en el registro)
  - `rating_average` (DECIMAL - promedio de calificaciones)
  - `created_at` (TIMESTAMP)

- **trips**
  - `id` (UUID, PK)
  - `driver_id` (UUID, FK -> users.id)
  - `origin_city` (VARCHAR)
  - `destination_city` (VARCHAR)
  - `departure_time` (TIMESTAMP)
  - `total_seats` (INT)
  - `available_seats` (INT)
  - `price_per_seat` (DECIMAL)
  - `status` (ENUM: 'scheduled', 'completed', 'cancelled')
  - `created_at` (TIMESTAMP)

- **bookings**
  - `id` (UUID, PK)
  - `trip_id` (UUID, FK -> trips.id)
  - `passenger_id` (UUID, FK -> users.id)
  - `seats_reserved` (INT)
  - `deposit_amount` (DECIMAL - el 15% calculado por el backend y guardado al crear el booking)
  - `payment_id` (VARCHAR - ID de transacción de MercadoPago). Una reserva `expired` puede conservar un `payment_id`: el de un pago recibido después del vencimiento (ver el webhook en la sección 6).
  - `preference_id` (VARCHAR - ID de preferencia de Checkout Pro; nullable, sin UNIQUE)
  - `status` (ENUM: 'pending', 'confirmed', 'cancelled_by_passenger', 'expired')
  - `expires_at` (TIMESTAMPTZ, nullable - vencimiento de la reserva `pending`)
  - `created_at` (TIMESTAMP)
  - Restricciones: `seats_reserved > 0` y `deposit_amount > 0`; una reserva `pending` debe tener `expires_at` y una `confirmed` debe tener `payment_id`; `payment_id` es UNIQUE parcial (un pago no puede quedar asociado a dos bookings); y un índice UNIQUE parcial sobre `(trip_id, passenger_id)` permite como máximo una reserva activa (`pending` o `confirmed`) por pasajero y viaje, sin contar las `expired` ni `cancelled_by_passenger`.

- **reviews**
  - `id` (UUID, PK)
  - `trip_id` (UUID, FK -> trips.id)
  - `reviewer_id` (UUID, FK -> users.id)
  - `driver_id` (UUID, FK -> users.id)
  - `score` (INT - 1 a 5)
  - `comment` (TEXT)
  - `created_at` (TIMESTAMP)

El esquema se crea con scripts SQL versionados en `database/`. No usar referencias a `auth.users`, triggers ni políticas RLS de Supabase.

## 5. Reglas de Diseño (UI/UX)

- **Mobile-First:** La interfaz debe estar optimizada para teléfonos móviles (botones grandes, navegación inferior o menú hamburguesa claro).
- **Contacto post-pago:** El número de teléfono del conductor solo debe ser visible para el pasajero una vez que el estado del `booking` sea `confirmed` (MercadoPago aprobado).
- **Feedback:** Mostrar notificaciones claras (toasts/alertas) tras crear un viaje, error de pago, o cancelación exitosa.

## 6. Reglas de Código y Arquitectura

- **Separación de responsabilidades (API REST):** El backend de Node.js/Express debe exponer endpoints RESTful claros (`/api/auth`, `/api/trips`, `/api/bookings`, `/api/payments/webhook`). El frontend de React solo debe consumir estas rutas.
- **Arquitectura en capas en el backend:** `routes` → `controllers` → `services` (lógica de negocio) → acceso a datos (consultas a PostgreSQL). Los controllers no contienen lógica de negocio ni SQL.
- **Validación de entrada** en el backend para todos los endpoints (por ejemplo con Joi).
- **Transacciones en DB:** La reserva de un asiento debe manejarse con una transacción y bloqueo de la fila del viaje (`SELECT ... FOR UPDATE`) para evitar sobredemanda (race conditions): si dos personas reservan el último asiento a la vez, solo una debe lograrlo. El asiento se descuenta al **crear** el booking en estado `pending`, no al confirmarse el pago.
- **Vencimiento y liberación de asientos:** una función de barrido reutilizable (`releaseExpiredBookings()`) pasa a `expired` los bookings `pending` vencidos y devuelve sus asientos al viaje. No se usa cron ni `pg_cron`: se llama de forma perezosa al crear una reserva (obligatorio, dentro de la transacción y **antes del `INSERT` del booking**, porque los `pending` vencidos sin barrer cuentan para el índice UNIQUE de reserva activa), en `GET /api/trips`, `GET /api/trips/:id`, `GET /api/trips/mine` y, en la Fase 6, en "Mis reservas". El service siempre informa `expires_at` al crear el booking.
- **Consulta de una reserva:** `GET /api/bookings/:id` exige sesión (`requireAuth`, con los mismos 401 "No autenticado" y "Sesión expirada" que el resto de las rutas protegidas) y solo la puede consultar el pasajero dueño: el filtro de dueño va en el propio SQL (`WHERE b.id = $1 AND b.passenger_id = $2`) y el `:id` se valida con `isUuid` en el service antes de consultar la base. Una reserva inexistente, una ajena y un `:id` que no es UUID responden lo mismo: **404** con `{ error: "Reserva no encontrada" }`, para no filtrar qué ids existen. Es una **lectura pura**: una única consulta, sin abrir ninguna transacción, sin `SELECT ... FOR UPDATE` y sin ejecutar el barrido (`releaseExpiredBookings()` ni `releaseExpiredBookingsSafely()`), porque el webhook todavía puede confirmar una reserva `pending` vencida sin barrer y una lectura no debe cambiar ese estado. Responde **200** con `{ booking }`: `id`, `trip_id`, `seats_reserved`, `deposit_amount`, `status`, `expires_at`, `created_at`, `total_amount`, `is_expired` y un objeto `trip` con `origin_city`, `destination_city`, `departure_time`, `price_per_seat` y `status`. Nunca se devuelven `payment_id`, `preference_id`, `passenger_id`, `payment_url` ni datos del conductor. Los montos (`deposit_amount`, `total_amount` y `trip.price_per_seat`) son strings de dos decimales: `deposit_amount` y `price_per_seat` llegan como string porque el driver `pg` entrega así las columnas `NUMERIC`, sin pasarlas a número para no perder precisión. `is_expired` es `true` solo si `status = 'pending'` y `expires_at < now()`, calculado en la misma consulta con el reloj de la base (la misma condición que usa el barrido); el `status` se devuelve tal cual está en la base, sin un estado `expired` virtual, así que una reserva `pending` vencida puede seguir apareciendo como `pending` hasta el próximo barrido o hasta que el webhook la confirme. `requireAuth` no consulta la base: un token válido de un usuario que ya no existe pasa el middleware y recibe **404** en este endpoint, no 401.
- **Consulta de la reserva propia en un viaje:** `GET /api/trips/:id/my-booking`, donde `:id` es el id del **viaje**, exige sesión (`requireAuth`, con los mismos 401 "No autenticado" y "Sesión expirada" que el resto de las rutas protegidas); está pensado para que el detalle del viaje sepa si el usuario ya tiene una reserva activa y no le ofrezca reservar de nuevo. El `:id` se valida con `isUuid` en el service antes de consultar la base: un `:id` que no es UUID y un viaje inexistente responden lo mismo, **404** con `{ error: "Viaje no encontrado" }`, sin importar el estado del viaje (se consulta igual si está `scheduled`, `completed` o `cancelled`). Un viaje existente sin reserva activa del usuario no es un 404: responde **200** con `{ booking: null }`; cuentan como activas solo `pending` y `confirmed` (una `expired` o `cancelled_by_passenger` no cuenta, y una reserva activa de otro pasajero tampoco). Con reserva activa responde **200** con `{ booking }`, armado con la misma función que `GET /api/bookings/:id` (`toBookingDetail`): la forma y los campos son idénticos a los de ese endpoint (ver "Consulta de una reserva"). Una reserva `pending` vencida sin barrer se devuelve igual, con `status` `pending` e `is_expired` `true`: no hay un estado virtual. Es una **lectura pura**: una única consulta, el viaje con un `LEFT JOIN` a la reserva activa del usuario, sin transacción, sin `SELECT ... FOR UPDATE` y sin barrido; a diferencia de `GET /api/trips/:id`, que sí barre, si se consulta primero el detalle del viaje una reserva `pending` vencida ya habrá pasado a `expired` y esta consulta responde `{ booking: null }`. Nunca se devuelven `payment_id`, `preference_id`, `passenger_id`, `payment_url` ni datos del conductor. `requireAuth` no consulta la base: un token válido de un usuario que ya no existe recibe **200** con `{ booking: null }` (si el viaje existe), no 401.
- **Reserva activa única:** si el índice UNIQUE de reserva activa se viola igual (por ejemplo, por un doble clic), el service traduce el error a un mensaje claro para el usuario, no a un 500.
- **Pago con Checkout Pro:** `POST /api/bookings` responde **201** con `{ booking, payment_url }`: `payment_url` va al nivel superior; el `booking` incluye `deposit_amount` (el monto de la seña) pero no `payment_id` ni `preference_id`. La preferencia se crea **después del `COMMIT`** de la reserva y fuera de su transacción: una llamada externa dentro de la transacción mantendría bloqueado el viaje y frenaría al resto. `preference_id` se guarda como mejor esfuerzo después de crear la preferencia (si falla el guardado, la respuesta es igual 201) y el webhook **no** depende de él: encuentra la reserva por `external_reference`.
- **Preferencia de pago:** un único ítem con título `Seña: Origen → Destino` (tope propio de 100 caracteres), moneda ARS y monto igual a `deposit_amount`; `external_reference` igual al `id` del booking; `expires: true` y vencimiento alineado con el `expires_at` de la reserva, con fechas en offset `-03:00`; `ticket` excluido de los tipos de pago; `back_urls` hacia `${FRONTEND_URL}/reservas/pago/exito`, `${FRONTEND_URL}/reservas/pago/pendiente` y `${FRONTEND_URL}/reservas/pago/error`; `auto_return: 'approved'` **solo si `FRONTEND_URL` no es una URL local** (con URLs locales MercadoPago responde 400 si hay `auto_return`, verificado contra la sandbox); y `notification_url` = `${BACKEND_PUBLIC_URL}/api/payments/webhook` solo si `BACKEND_PUBLIC_URL` está configurada.
- **Fallo al iniciar el pago:** si falla la creación de la preferencia, se compensa en una transacción nueva (primero se bloquea el viaje y después la reserva): la reserva pasa de `pending` a `expired` y se devuelven los asientos; el endpoint responde **502** con "No pudimos iniciar el pago. Intentá de nuevo en unos minutos.". Si la compensación falla, se loguea y la reserva vence sola. Una reserva compensada queda `expired` con `expires_at` en el futuro.
- **Cálculo de la seña:** se hace solo en el backend, en el service, como función pura y con enteros. El total es `price_per_seat * seats_reserved` (pesos enteros) y la seña en centavos es `total * 15`, sin flotantes ni redondeo. El 15 es una constante del código, no una variable de entorno. El monto se guarda en `deposit_amount` al crear el booking; nunca se acepta un monto enviado por el frontend. El webhook compara el monto aprobado con `deposit_amount`. La API valida `price_per_seat` como entero positivo (1 a 5.000.000), pero la columna `price_per_seat` es `NUMERIC(10,2)`; por eso el service debe verificar que el precio sea entero antes de calcular la seña y fallar con un error claro si no lo es. `deposit_amount` se guarda en pesos con dos decimales (los centavos divididos por 100); el cálculo interno se hace en enteros para evitar errores de flotantes.
- **Total informativo de la reserva:** `total_amount` (`price_per_seat * seats_reserved`, sin la seña) se calcula solo en el backend, en el service, reutilizando la validación de enteros de la seña; es informativo, no se usa para cobrar ni se acepta del frontend. Como la reserva no guarda el precio al reservar, sale del precio **actual** del viaje: es una limitación conocida para cuando exista edición de viajes.
- **Webhooks de MercadoPago:**
  - Validar la firma `x-signature` con el validador del SDK (`WebhookSignatureValidator`) sobre el manifiesto `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` y el secreto propio del webhook (`MP_WEBHOOK_SECRET`). `data.id` y `type` se leen solo de la query string, nunca del cuerpo. No hay ventana de tolerancia sobre `ts` (en los avisos del sandbox): es una decisión consciente, sin protección de repetición por antigüedad, que se mitiga consultando siempre el pago real, confirmando de forma condicional y con `payment_id` UNIQUE. Firma ausente, malformada o inválida, o aviso sin `data.id` válido (por ejemplo, un IPN viejo): **401**. Firma válida con `type` distinto de `payment` (o ausente): **200** sin actuar.
  - **No confiar en el cuerpo del webhook:** consultar el estado real del pago a la API de MercadoPago usando el ID recibido antes de confirmar nada.
  - La consulta del pago se hace **fuera de la transacción**. Después, en una transacción corta, se bloquea **solo** la fila del booking (`SELECT ... FOR UPDATE`): no se bloquean viajes, no se descuentan ni devuelven asientos y no se ejecuta el barrido.
  - Antes de confirmar, comprobar sobre el pago consultado a la API: estado aprobado, `external_reference` igual al `id` de un booking existente, moneda ARS y monto igual a `deposit_amount`, comparado en centavos enteros y sin flotantes. Si algo no coincide, no se confirma el booking.
  - El webhook confirma el booking (`pending` -> `confirmed`); el descuento de asientos ocurre al crear la reserva.
  - La confirmación es una transición condicional (`UPDATE ... WHERE status = 'pending'`): es lo que hace al procesamiento idempotente (si el mismo aviso llega dos veces, no se confirma el booking dos veces). Un `payment_id` no puede quedar asociado a dos bookings (UNIQUE).
  - Se procesa primero y se responde al final: **200** si se procesó bien o si el aviso es válido pero no corresponde actuar (otro `type`, pago no aprobado, `external_reference` ausente o inválido, booking inexistente, moneda o monto distinto o no interpretable, `payment_id` ya en uso por otro booking, y otros 4xx de MercadoPago como 400 o 422): un reintento no lo arreglaría y no se registran datos sensibles; **401** si la firma es inválida o falta `data.id`; **502** si falla la consulta a MercadoPago (404, 429, 5xx, timeout, error de red o respuesta inválida), para provocar el reintento de MercadoPago; **503** ante un problema de configuración o infraestructura propia (falta `MP_WEBHOOK_SECRET`, falta `MP_ACCESS_TOKEN`, MercadoPago responde 401 o 403, o falla la conexión a la base), también para provocar el reintento; **500** solo ante bugs.
  - El webhook **no** ejecuta el barrido de reservas vencidas.
  - Por estado del booking (todos responden **200** `{ received: true }`): `pending` se confirma con el `payment_id`, aunque haya vencido `expires_at` sin barrido; `confirmed` con el mismo `payment_id` es un duplicado; `confirmed` con otro `payment_id` no se pisa y se registra una advertencia (posible doble cobro, se resuelve a mano); `expired` no se revive: se guarda el `payment_id` sin cambiar el estado (para poder listar los pagos recibidos de reservas vencidas, `status = 'expired' AND payment_id IS NOT NULL`, y resolverlos a mano) y un segundo pago distinto no pisa el primero; `cancelled_by_passenger` no se toca ni se guarda el `payment_id` (pendiente de la Fase 6). Sigue siendo una limitación conocida del MVP porque no hay reembolsos.
  - **Logs:** el service registra un resultado por aviso (`outcome` en los 200 y `reason` en los errores) y el `x-request-id`; nunca la firma, el secreto, el token, ids de pago o de reserva ni montos. Los `outcome` posibles son `tipo_ignorado`, `respuesta_mp_ignorada`, `pago_no_aprobado`, `referencia_invalida`, `booking_inexistente`, `moneda_distinta`, `monto_invalido`, `monto_distinto`, `confirmado`, `duplicado`, `confirmado_con_otro_pago`, `vencida_pago_guardado`, `vencida_duplicado`, `vencida_pago_ya_guardado`, `cancelada_por_pasajero` y `payment_id_en_uso`.
  - **Prueba manual en sandbox:** en desarrollo el servidor se expone con ngrok para recibir los webhooks del sandbox. La reserva se paga con la cuenta **compradora** de prueba (no la vendedora), en una ventana de incógnito. En el panel de MercadoPago (modo prueba) el webhook se configura con la URL completa que termina en `/api/payments/webhook` (con solo el dominio, el simulador del panel recibe 404) y el secreto que genera el panel va en `MP_WEBHOOK_SECRET`.

## 7. Autenticación (JWT propio)

- **Registro:** `POST /api/auth/register` con `{ email, password, name, phone }`. Contraseña mínima de 8 caracteres. Si el email ya existe, responder 409.
- **Contraseñas:** hash con bcrypt (10 rondas). Nunca en texto plano ni en logs.
- **Login:** `POST /api/auth/login`. Ante cualquier fallo (email inexistente o contraseña incorrecta) responder **el mismo** 401 con el mensaje genérico "Credenciales inválidas".
- **Logout:** `POST /api/auth/logout` borra la cookie.
- **Sesión actual:** `GET /api/auth/me` devuelve el perfil del usuario autenticado.
- **Token:** JWT con `{ id, email }`, firmado con `JWT_SECRET`, vencimiento de 1 día (`JWT_EXPIRES_IN=1d`).
- **Cookie:** nombre `token`, `httpOnly`, `sameSite: 'lax'`, `secure` solo en producción, `maxAge` de 1 día. **Solo cookie:** no usar header `Authorization: Bearer` ni `localStorage`.
- **Frontend:** todas las peticiones con `credentials: 'include'`. Al cargar la app se consulta `/api/auth/me` para saber si hay sesión.
- **Protección de rutas:** middleware que lee `req.cookies.token`, verifica el JWT y deja `req.user`. Responder 401 "No autenticado" si falta, y 401 "Sesión expirada" si venció. Un middleware opcional permite acceso sin sesión en la búsqueda de viajes.
- **`JWT_SECRET`:** largo y aleatorio, generado con `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`. Solo en `.env`, nunca en el repositorio.

## 8. Variables de entorno

Detallar en archivos `.env.example` (backend y frontend), **sin valores reales**:

- Backend: `PORT`, `NODE_ENV`, `DATABASE_URL`, `FRONTEND_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `BOOKING_EXPIRATION_MINUTES` (minutos de vencimiento de la reserva `pending`, 20 por defecto), `MP_ACCESS_TOKEN` (access token de prueba; **opcional** al arrancar: si falta, crear una preferencia falla con 502 y el webhook responde **503** para que MercadoPago reintente), `MP_PUBLIC_KEY` (public key de prueba; hoy no se usa: Checkout Pro redirige a MercadoPago), `MP_WEBHOOK_SECRET` (clave secreta para validar la firma `x-signature` del webhook; **opcional** al arrancar, como `MP_ACCESS_TOKEN` y `BACKEND_PUBLIC_URL`: una variable vacía se trata como ausente. Sin secreto, el endpoint responde **503** para que MercadoPago reintente; nunca se valida con un secreto vacío), `BACKEND_PUBLIC_URL` (URL de ngrok para webhooks en desarrollo; **opcional** al arrancar, si está debe ser una URL `http` o `https` válida y se usa para `notification_url`).
- Frontend: `VITE_API_URL`.

## 9. Fases de desarrollo

Cada fase termina probada, commiteada y aprobada antes de pasar a la siguiente.

0. **Base del proyecto:** estructura de carpetas (`frontend/`, `backend/`, `database/`), `docker-compose.yml` con PostgreSQL, `.gitignore`, `.env.example`, `AGENTS.md`, `README` inicial.
1. **Base de datos:** scripts SQL de las cuatro tablas y verificación de la conexión.
2. **Autenticación JWT:** registro, login, logout, `/me` y rutas protegidas.
3. **Viajes (conductor):** crear viaje y listar "mis viajes".
4. **Búsqueda (pasajero):** buscador por ciudad y fecha, y detalle de viaje.
5. **Reserva y pago de la seña:** reserva con transacción y descuento de asiento, vencimiento de la reserva `pending`, redirección a MercadoPago (Checkout Pro) sandbox y webhook de confirmación.
6. **Mis reservas y cancelaciones:** incluye el barrido perezoso de reservas vencidas al listar "Mis reservas". Entra en esta fase retomar el pago de una reserva `pending` (la consulta de una reserva no devuelve el enlace de pago).
7. **Calificaciones.**
8. **Pulido mobile-first, mensajes de error y README final.**

### Fase posterior (NO implementar ahora)

Dockerización completa de frontend y backend, pipeline de CI con GitHub Actions, despliegue en la nube y práctica con Kubernetes (minikube). Se hará una vez terminado y probado el MVP.

## 10. Directiva de inicio

Comenzá por la **Fase 0**, pero **primero presentá el plan** (estructura de carpetas, contenido del `docker-compose.yml`, variables de entorno y archivos que vas a crear) y esperá mi aprobación antes de crear nada. No pases a la Fase 1 sin que yo lo confirme.
