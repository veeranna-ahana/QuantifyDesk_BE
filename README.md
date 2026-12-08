# QuantifyDesk_BE
Backend code we will manage here

## Docker

Build and run the backend from this directory:

```sh
docker build -t quantifydesk-be .
docker run --name quantifydesk-be --env-file .env -p 5000:5000 quantifydesk-be
```

Provide the existing application environment through `--env-file` or your deployment platform; the image does not contain `.env` files. If `PORT` is set to a value other than `5000`, publish that container port instead.

## Application Monitoring

- `GET /metrics` exposes Prometheus-format application, process, system, runtime, HTTP, and security metrics. Restrict access to this endpoint to the monitoring network.
- `GET /api/health` retains its existing response.
- `GET /ready` returns `503` until the HTTP server is listening, then `200`; readiness does not check database or external-service availability.
- Requests receive an `X-Request-ID` response header. Structured request logs include the ID, method, normalized route, status, and duration; request bodies, headers, and query strings are not logged.
- Database metrics are disabled.

Monitoring labels and endpoint behavior can be optionally configured through `APP_NAME`, `APP_ENV`, `APP_VERSION`, `APP_INSTANCE`, `METRICS_PATH`, `METRICS_ENABLED`, and `METRICS_COLLECTION_INTERVAL_MS`. No new environment variables are required.
