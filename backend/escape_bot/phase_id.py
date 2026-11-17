"""Open-ended phase identifiers; the set of phases belongs to scenario data."""

class _PhaseIdMeta(type):
    def __getattr__(cls, name: str):
        # Compatibility with symbolic callers without enumerating story phases.
        if name.isupper() and not name.startswith('_'):
            return cls(name.lower())
        raise AttributeError(name)


class PhaseId(str, metaclass=_PhaseIdMeta):
    @property
    def value(self) -> str:
        return str(self)
