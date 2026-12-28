# Schemathesis hooks for the /v1 contract run (TST-040). Loaded through SCHEMATHESIS_HOOKS by
# tests/contract/schemathesis.ts. Purpose: make the happy paths reachable, so "0 failures" also means
# the write handlers ran with valid data. Only components Schemathesis generated as POSITIVE are
# changed (a negative case keeps its deliberate violation); Schemathesis revalidates every changed
# component, so a case that a hook makes valid is judged as valid.
#   POST /v1/leads                 real event id, answers that fit (none), capture time inside the window, a fresh Idempotency-Key
#   PATCH /v1/leads/{leadId}       a seeded lead and its current ETag as If-Match
#   .../deliveries/{deliveryId}    a real (webhook, delivery) pair; redeliver too
#   POST /v1/webhooks/{id}/verify  the seeded (verified) subscription
#   POST /v1/oauth/token           half of the positive cases with the run's own client credentials
#   POST/PATCH /v1/webhooks        the local receiver as URL (random URLs are refused: url_not_allowed), a sandbox subscription to change
# Stateful steps keep the ids their links supplied; the seeded subscription is never deleted or changed.
# Seeds come from the runner through the environment (ST_* variables).
import json
import os
import random
import uuid

import requests
import schemathesis
from schemathesis.core.parameters import ParameterLocation as L

BASE = os.environ["ST_BASE"]
TOKEN = os.environ["ST_TOKEN"]
EVENT = os.environ["ST_EVENT_ID"]
LEADS = os.environ["ST_LEAD_IDS"].split(",")
WEBHOOK = os.environ["ST_WEBHOOK_ID"]
SANDBOX = os.environ["ST_SANDBOX_WEBHOOK_ID"]  # a subscription the run may change freely
RX_URL = os.environ["ST_RX_URL"]  # the local receiver (answers the verification challenge)
DELIVERIES = os.environ["ST_DELIVERY_IDS"].split(",")
KEY_ID = os.environ["ST_KEY_ID"]
rng = random.Random(int(os.environ.get("ST_HOOK_SEED", "20261128")))


def positive(case, loc):
    meta = case.meta
    return meta is None or not meta.is_negative_at(loc)


def linked(case):
    """stateful phase: ids come from the links (resources just created); never replace them"""
    meta = case.meta
    return meta is not None and meta.phase.name == "stateful"


@schemathesis.hook
def before_call(context, case, kwargs):
    label = f"{case.operation.method.upper()} {case.operation.path}"
    # the seeded subscription must survive the run (other operations depend on it)
    if label in ("DELETE /v1/webhooks/{webhookId}", "PATCH /v1/webhooks/{webhookId}") and (case.path_parameters or {}).get("webhookId") == WEBHOOK:
        case.path_parameters = {**case.path_parameters, "webhookId": str(uuid.uuid4())}
        return
    if linked(case) and label != "PATCH /v1/leads/{leadId}":
        return
    if label == "POST /v1/leads" and isinstance(case.body, dict) and positive(case, L.BODY) and rng.random() < 0.8:
        b = dict(case.body)
        b["eventId"] = EVENT
        b.pop("answers", None)
        b.pop("capturedAt", None)
        b.pop("completedAt", None)
        b.pop("id", None)
        case.body = b
        # generated keys repeat ("0", "a"...): with another body that is 422 idempotency_key_reused, by design
        if positive(case, L.HEADER) and (case.headers or {}).get("Idempotency-Key") is not None:
            case.headers = {**case.headers, "Idempotency-Key": str(uuid.uuid4())}
    elif label == "PATCH /v1/leads/{leadId}":
        if positive(case, L.PATH) and not linked(case) and rng.random() < 0.8:
            case.path_parameters = {**(case.path_parameters or {}), "leadId": rng.choice(LEADS)}
        if isinstance(case.body, dict) and positive(case, L.BODY) and rng.random() < 0.8:
            b = dict(case.body)
            b.pop("answers", None)
            b.pop("complete", None)
            case.body = b
        if positive(case, L.HEADER) and not (linked(case) and (case.headers or {}).get("If-Match")) and rng.random() < 0.85:
            lead = (case.path_parameters or {}).get("leadId")
            r = requests.get(f"{BASE}/v1/leads/{lead}", headers={"Authorization": f"Bearer {TOKEN}"}, timeout=10)
            if r.status_code == 200 and r.headers.get("etag"):
                case.headers = {**(case.headers or {}), "If-Match": r.headers["etag"]}
    elif label in ("GET /v1/webhooks/{webhookId}/deliveries/{deliveryId}", "POST /v1/webhooks/{webhookId}/deliveries/{deliveryId}/redeliver"):
        if positive(case, L.PATH) and rng.random() < 0.8:
            case.path_parameters = {"webhookId": WEBHOOK, "deliveryId": rng.choice(DELIVERIES)}
    elif label in ("POST /v1/webhooks", "PATCH /v1/webhooks/{webhookId}"):
        if label.startswith("PATCH") and positive(case, L.PATH) and rng.random() < 0.7:
            case.path_parameters = {"webhookId": SANDBOX}
            if positive(case, L.HEADER) and (case.headers or {}).get("If-Match") is not None:
                case.headers = {k: v for k, v in case.headers.items() if k != "If-Match"}
        if isinstance(case.body, dict) and positive(case, L.BODY) and "url" in case.body and rng.random() < 0.6:
            case.body = {**case.body, "url": RX_URL}
            case.body.pop("eventIds", None)
    elif label == "POST /v1/oauth/token" and isinstance(case.body, dict) and positive(case, L.BODY) and rng.random() < 0.5:
        case.body = {"grant_type": "client_credentials", "client_id": KEY_ID, "client_secret": TOKEN}
    elif label == "POST /v1/webhooks/{webhookId}/verify":
        if positive(case, L.PATH) and rng.random() < 0.8:
            case.path_parameters = {"webhookId": WEBHOOK}
