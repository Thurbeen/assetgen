from dataclasses import dataclass


@dataclass(frozen=True)
class Pin:
    repo: str
    revision: str
    upsampler_revision: str


MODELS: dict[str, Pin] = {
    "flux-3-image-klein": Pin(
        "black-forest-labs/flux-3-image-klein",
        "3b767ff9b5261d71645e2ec49d87d298d955238d",
        "a57899549f8f6f64c6c4d88db30827d496ff76d0",
    ),
}
