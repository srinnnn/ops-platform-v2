"""Compare header spelling without case or whitespace differences."""
def header_key(value):
    return ''.join(str(value or '').split()).casefold()


def canonical_headers(values, required):
    aliases = {header_key(name): name for name in required}
    return [aliases.get(header_key(value), str(value).strip() if value is not None else '') for value in values]
