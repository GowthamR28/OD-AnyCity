# Contributing

Bug reports, fixes and local knowledge about a city are all welcome.

## Ways to help

- **Try your own city** and [open an issue](https://github.com/GowthamR28/OD-AnyCity/issues/new/choose) if something breaks or a result looks wrong.
- **Compare a city with real data.** The flows have not been checked against an Indian travel survey. A comparison is the most useful contribution, even if the match is poor.
- **Fix something.** For anything large, open an issue first so we can agree on the approach.

## Set up

Python 3.10 is the version the tool is developed on. Node is only needed for one test file.

```
pip install -r requirements-dev.txt
uvicorn server.app:app --reload --port 8000
```

The eight included cities work without a key or the model. Setting up new cities needs both; see [Add a city](README.md#add-a-city).

## Before you open a pull request

```
python -m unittest discover -s tests -t .
node --test tests/classes.test.mjs
```

- Both must pass. They also run automatically on every pull request.
- Add a test when you fix a bug or change how numbers are worked out.
- Keep one change per pull request, and say what you checked.
- For anything visible, add a screenshot.

## Where things are

| Folder | What it does |
|---|---|
| `server/` | The API, the estimate for your zones, and the queue that sets up cities |
| `web/` | The map and panels. Plain JavaScript with no build step |
| `tools/` | Scripts that run the model and prepare a city |
| `data/`, `cities/` | The included cities |

## Two rules

- **Never commit a key.** Keep it in `.env`, which git ignores.
- **Say what is modelled.** Any new number shown to users should make clear whether it is modelled, assumed or measured.

By contributing, you agree that your work is shared under the [MIT licence](LICENSE).
