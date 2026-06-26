# TTN -> Firebase Webhook

Este proyecto recibe uplinks de The Things Stack en `/ttnUplink` y guarda puntos GPS en Firebase Realtime Database usando la sesion activa del collar.

## Flujo

1. TTN envia un `POST` al endpoint `/ttnUplink`.
2. El servidor toma `end_device_ids.device_id`.
3. Busca el collar en `devices/{deviceId}`.
4. Lee la sesion activa en `collares/{collarId}/current`.
5. Guarda el punto en `collares/{collarId}/sessions/{sessionId}/points/{timestamp}`.

Tambien soporta temporalmente la estructura antigua `collares/{collarId}/sessions/current` si `ALLOW_LEGACY_SESSION_CURRENT=true`.

## Estructura esperada en Firebase

```json
{
  "devices": {
    "collar1": {
      "collarId": "12345"
    },
    "collar-joseph-node": {
      "collarId": "3"
    }
  },
  "collares": {
    "12345": {
      "current": {
        "sessionId": "20260223-101233",
        "by": "uid-del-usuario",
        "ts": 1771841553705,
        "active": true
      }
    }
  }
}
```

## Configuracion

1. Copia `.env.example` a `.env`.
2. Coloca tu service account de Firebase como `serviceAccountKey.json` dentro de esta carpeta o ajusta `FIREBASE_SERVICE_ACCOUNT_PATH`.
3. Instala dependencias:

```bash
npm install
```

4. Ejecuta:

```bash
npm start
```

## Variables

- `PORT`: puerto local del servidor.
- `FIREBASE_DATABASE_URL`: URL de Realtime Database.
- `FIREBASE_SERVICE_ACCOUNT_PATH`: ruta al JSON del service account.
- `TTN_WEBHOOK_TOKEN`: opcional. Si lo defines, TTN debe enviar `Authorization: Bearer ...`.
- `ALLOW_LEGACY_SESSION_CURRENT`: `true` o `false`.

## Endpoint de prueba

- `GET /health`
- `POST /ttnUplink`

## Recomendaciones

- Usa `collares/{collarId}/current` como estructura oficial.
- Revoca las API keys o tokens compartidos en esta conversacion cuando terminemos.
