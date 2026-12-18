# NestJS Observe pull request impact

A GitHub Action that comments on a pull request with what the code it changes does in production: calls, response times, errors, and the error budget of any SLO on a changed route. The numbers come from [NestJS Observe](https://observe.nestjs.com).

> [!NOTE]
> Not released yet. There is no `v1` tag, and the Observe API doesn't answer the Action yet.

> ### 🔭 The routes this pull request changes serve 21% of production requests
>
> | Changed                       | By day   |       Traffic |         Time |     Errors |
> | :---------------------------- | :------- | ------------: | -----------: | ---------: |
> | `OrdersService.applyDiscount` | `▇██▇▄▄` | 3,100 an hour | 4 ms average |       none |
> | `GET /orders`                 | `▇██▇▄▄` | 2,400 an hour |   p95 120 ms |       none |
> | `POST /checkout/:orderId/pay` | `▇██▇▃▃` |   900 an hour |   p95 310 ms | 0.2% (5xx) |
>
> Averages over the last 7 days, for the code this pull request changes itself. Each bar is a whole day, oldest first.

An SLO on a changed route is named as well, in a warning when little of its error budget is left.

## Set it up

Connect the repository under **GitHub** in your Observe project's settings, then add `.github/workflows/observe.yml`:

```yaml
name: Observe
on: pull_request

permissions:
  contents: read
  id-token: write

concurrency:
  group: observe-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  impact:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 2
      - uses: nestjs/observe-action@v1
```

There is no key to store: `id-token: write` lets GitHub tell Observe which repository and pull request the run is for. It gives no write access to anything.

| Input          | Use it when                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `route-prefix` | Your global prefix isn't a plain string in `setGlobalPrefix()`, or routes are mounted with `RouterModule` |

There is one comment for each pull request, and new commits update it. Pull requests from forks get no comment. It needs a paid Observe plan.

## What is sent

Class names, method names, HTTP methods and route paths of what changed, and whether each is changed, new or removed. No code, file names or commit messages. Each run's log shows exactly what was sent.

The Action reads the pull request from git and runs none of its code. It never fails your build: when something is wrong, it leaves a warning.

## What counts as a change

A method's own code or decorators, or its controller's path. Formatting and comments don't count, and neither does code that calls a changed method. A guard added to a whole controller, or a new global prefix, isn't noticed either.

## Development

```bash
npm install
npm run build
npm test
```

`npm run build` writes `dist/index.js`, which is committed because GitHub runs it as it is. The tests run that built file, so build first.

`src/reader` is a copy of the reader of the [editor extension](https://github.com/nestjs/observe-vscode): see [its README](src/reader/README.md).

## License

[MIT](LICENSE). The built file contains TypeScript, under the [Apache License 2.0](ThirdPartyNotices.txt).
