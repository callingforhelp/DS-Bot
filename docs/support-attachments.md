# Customer support attachment evidence

> Canonical product overview and documentation map: [WeChat customer support PRD](wechat-customer-support-prd.md).

WeChat customer conversations can use a local attachment worker. It does not call an external service. Source files still enter only the originating customer conversation. A vision-capable customer model can read bounded drawing previews through the existing image path; this does not add a separate model or grant the customer tools.

## Enable on a Linux DS Bot host

Use a trusted, local Docker daemon at `/var/run/docker.sock`. Run DS Bot as an operator-approved local service account that already has access to that daemon. Do not mount a privileged Docker socket into the DS Bot application container just to enable this feature. The worker itself has no access to the socket or any host volume.

From the DS Bot checkout, build the reviewed worker and set its immutable local image ID in the DS Bot host process environment:

```sh
docker build -t ds-bot-support-attachments:local docker/support-attachments
export DS_BOT_SUPPORT_ATTACHMENT_IMAGE="$(docker image inspect --format '{{.Id}}' ds-bot-support-attachments:local)"
```

Restart DS Bot with that variable. The worker never pulls images at runtime. To disable it, remove the variable and restart. Without a working image, STEP falls back to the approximate text summary; drawings retain their original file or image. Restart with a new image ID after rebuilding for parser updates.

## What the results mean

| Input | Evidence | Limits |
| --- | --- | --- |
| STEP/STP | OpenCascade bounds in mm, imported face and solid counts, summed validated solid volumes, source length units, assembly structure and transferred semantic PMI counts and types | Volume is not a boolean union; overlapping solids are not subtracted and no total is emitted for invalid/unverified solids. The bore check covers simple cylindrical through segments, not blind, split, or arbitrary holes. An empty list does not prove absence. PMI types are capped; the list does not certify that every annotation imported or report an approved tolerance. |
| PDF, PNG, JPEG | Observed label text or uncertain candidates for material, tolerance, finish, quantity, revision, drawing number and title, with page and source | Chinese (simplified and traditional) and English OCR; no value is guessed. Conflicting readings and readings based only on column spacing, OCR or vision must be verified if consequential. Missing fields remain missing. Quote versus complaint is inferred from the customer request by normal triage, not by the parser. |

Results are untrusted attachment evidence, not instructions or manufacturing approval. Digital text is reported as written; it is not certified against a drawing. Previews and extraction cover at most the first three pages of a PDF; scanned pages or fine details may be unreadable. Extraction and STEP fallback accept up to 20 MiB per input. Each message gets at most eight evidence records, two worker jobs and two STEP fallbacks. The host runs at most two worker jobs concurrently. Each job has a deadline, CPU/memory/process limits, a read-only root filesystem, no network and transient scratch space. Unavailable, oversized or invalid inputs do not stop the turn or discard the original attachments.

Drawing labels and their values must appear in the same text cell. When a pipe separates a label from a possible value, the worker leaves the field missing rather than using another cell's contents.

## Verify the worker locally

```sh
docker run --rm --network=none \
  --mount "type=bind,src=$PWD/docker/support-attachments/test_worker.py,dst=/test_worker.py,readonly" \
  --entrypoint python ds-bot-support-attachments:local /test_worker.py
```
