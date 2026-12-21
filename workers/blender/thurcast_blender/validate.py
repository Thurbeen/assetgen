from types import NoneType, UnionType
from typing import Any, Literal, NotRequired, TypeAliasType, Union, get_args, get_origin, get_type_hints, is_typeddict


def problems(value: object, expected: object, at: str = "") -> list[str]:
    here = at or "the document"
    if isinstance(expected, TypeAliasType):
        return problems(value, expected.__value__, at)
    if expected is Any:
        return []
    if expected is None or expected is NoneType:
        return [] if value is None else [f"{here} is not null"]
    origin = get_origin(expected)
    if origin is NotRequired:
        return problems(value, get_args(expected)[0], at)
    if origin is Literal:
        allowed = get_args(expected)
        return (
            []
            if any(type(value) is type(one) and value == one for one in allowed)
            else [f"{here} is not one of {allowed}"]
        )
    if origin in (Union, UnionType):
        return [] if any(not problems(value, one, at) for one in get_args(expected)) else [f"{here} has the wrong type"]
    if origin is dict:
        if not isinstance(value, dict):
            return [f"{here} is not an object"]
        of = get_args(expected)[1]
        return [problem for key, item in value.items() for problem in problems(item, of, f"{at}/{key}")]
    if origin is list:
        if not isinstance(value, list):
            return [f"{here} is not an array"]
        return [
            problem
            for index, item in enumerate(value)
            for problem in problems(item, get_args(expected)[0], f"{at}/{index}")
        ]
    if is_typeddict(expected):
        return fields_problems(value, expected, at)
    if expected is str:
        return [] if isinstance(value, str) else [f"{here} is not a string"]
    if expected is bool:
        return [] if isinstance(value, bool) else [f"{here} is not a boolean"]
    if expected is float:
        return [] if isinstance(value, (int, float)) and not isinstance(value, bool) else [f"{here} is not a number"]
    raise TypeError(f"the contract uses a type this check does not know: {expected!r}")


def fields_problems(value: object, expected: Any, at: str) -> list[str]:
    if not isinstance(value, dict):
        return [f"{at or 'the document'} is not an object"]
    hints = get_type_hints(expected, include_extras=True)
    required = {key for key, hint in hints.items() if get_origin(hint) is not NotRequired}
    found = [f"{at}/{key} is missing" for key in sorted(required - value.keys())]
    found += [f"{at}/{key} is not a field of the contract" for key in sorted(value.keys() - hints.keys())]
    return found + [
        problem
        for key in sorted(hints.keys() & value.keys())
        for problem in problems(value[key], hints[key], f"{at}/{key}")
    ]
