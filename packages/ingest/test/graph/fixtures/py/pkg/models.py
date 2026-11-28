"""Data models used by the service layer of the fixture package."""
import json


class Base:
    pass


class User(Base):
    """A user record with a name and an email address field."""

    def __init__(self, name: str):
        self.name = name

    @property
    def display(self) -> str:
        return self.name.title()

    def to_json(self) -> str:
        return json.dumps({"name": self.display})


def load(raw: str) -> User:
    return User(json.loads(raw)["name"])
