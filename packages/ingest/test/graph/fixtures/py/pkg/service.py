from .models import User, load


def greet(raw: str) -> str:
    user = load(raw)
    return user.to_json()


def make() -> User:
    def inner(x):
        return x
    return User(inner("a"))
