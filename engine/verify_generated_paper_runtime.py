"""Verify that a local generated-paper runtime can load its frozen engine."""
import json
import sys

from quant_tools import _research_stage


def verify(implementation):
    import arch
    import exchange_calendars
    import research
    import scipy.special
    import statsmodels.tsa.stattools

    _, source = _research_stage({
        "wizard": True,
        "research_stage": "forward",
        "start": "2000-01-01",
        "forward_start": "2000-01-02",
        "end": "2000-01-03",
        "expected_implementation": implementation,
    })
    return source["implementationSha256"]


if __name__ == "__main__":
    try:
        implementation = verify(json.load(sys.stdin)["args"]["implementation"])
        result = {"ok": True, "result": {"implementation": implementation}}
    except Exception as error:
        result = {"ok": False, "error": {"message": str(error)}}
    print(json.dumps(result))
