"""Adapt P3's shared preview dispatch to bounded ASGI request streaming."""

from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect, Request
from starlette.responses import Response

from .api import MAX_REQUEST_BYTES, PreparedPreview, prepare_preview, preview_response
from .validation import PreviewError


INPUT_HEADERS = {
    b"content-type": "CONTENT_TYPE",
    b"content-length": "CONTENT_LENGTH",
    b"content-encoding": "HTTP_CONTENT_ENCODING",
    b"cookie": "HTTP_COOKIE",
    b"origin": "HTTP_ORIGIN",
    b"x-csrf-token": "HTTP_X_CSRF_TOKEN",
}


def request_fields(scope):
    fields = {"PATH_INFO": scope["path"], "REQUEST_METHOD": scope["method"]}
    for name, raw in scope["headers"]:
        field = INPUT_HEADERS.get(name.lower())
        if field is None:
            continue
        value = raw.decode("latin-1")
        if field in fields:
            # HTTP/2 may split cookies. P3 still rejects duplicate auth cookie
            # names. Every other header checked here must have one value.
            value = f"{fields[field]}; {value}" if field == "HTTP_COOKIE" else ""
        fields[field] = value
    return fields


async def read_body(request, length):
    body = bytearray()
    async for chunk in request.stream():
        size = len(body) + len(chunk)
        if size > MAX_REQUEST_BYTES:
            raise PreviewError("REQUEST_TOO_LARGE", status=413)
        if size > length:
            raise PreviewError("INVALID_JSON", status=400)
        body.extend(chunk)
    return body


def create_asgi_application(authorize):
    async def app(scope, receive, send):
        try:
            result = await run_in_threadpool(prepare_preview, request_fields(scope), authorize)
            if isinstance(result, PreparedPreview):
                raw = await read_body(Request(scope, receive=receive), result.content_length)
                result = await run_in_threadpool(result.evaluate, raw)
        except ClientDisconnect:
            return
        except PreviewError as exc:
            result = exc
        status, headers, payload = preview_response(result)
        await Response(payload, status_code=status, headers=dict(headers))(scope, receive, send)

    return app
