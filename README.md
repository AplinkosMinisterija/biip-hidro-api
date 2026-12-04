# BĮIP Hidro API

[![License](https://img.shields.io/github/license/AplinkosMinisterija/biip-hidro-api)](https://github.com/AplinkosMinisterija/biip-hidro-api/blob/main/LICENSE)
[![GitHub issues](https://img.shields.io/github/issues/AplinkosMinisterija/biip-hidro-api)](https://github.com/AplinkosMinisterija/biip-hidro-api/issues)
[![GitHub stars](https://img.shields.io/github/stars/AplinkosMinisterija/biip-hidro-api)](https://github.com/AplinkosMinisterija/biip-hidro-api/stargazers)

This repository contains the source code and documentation for the BĮIP Hidro API, developed by the Aplinkos
Ministerija.

## Table of Contents

- [About the Project](#about-the-project)
- [Getting Started](#getting-started)
  - [Installation](#installation)
  - [Usage](#usage)
- [Public reads](#public-reads)
- [Tests](#tests)
- [Deployment](#deployment)
- [Contributing](#contributing)
- [License](#license)

## About the Project

The BĮIP Hidro API is designed to provide information and functionalities related to hydro power plants located in Lithuania.

## Getting Started

To get started with the BĮIP Hidro API, follow the instructions below.

### Installation

1. Clone the repository:

   ```bash
   git clone https://github.com/AplinkosMinisterija/biip-hidro-api.git
   ```

2. Install the required dependencies:

   ```bash
   cd biip-hidro-api
   yarn install
   ```

### Usage

1. Set up the required environment variables. Copy the `.env.example` file to `.env` and provide the necessary values for the variables.

2. Start the API server:

   ```bash
   yarn dc:up
   yarn dev
   ```

The API will be available at `http://localhost:3000/hidro`.

## Public reads

The API serves these GET routes under `/hidro/api`.

| Route | Response |
| --- | --- |
| `/ping` | Health check timestamp |
| `/hydroPowerPlants/map` | Plant array with observation arrays |
| `/hydroPowerPlants/table` | Plant array with violation counts and latest basin readings |
| `/hydroPowerPlants/:id` | Stored plant details |
| `/hydroPowerPlants/uetk/:id` | Plant details enriched with GIS fields where available |
| `/events/all` | Observation array |

- Both detail paths take a decimal plant ID from `1` to `2147483647`. A missing active plant returns `404`.
- Map and observation queries require `time.$gte` and `time.$lt` as ISO timestamps with a time zone. The range includes the start, excludes the end and can span up to 31 elapsed days. Query parameters accept a JSON object or its bracket-encoded equivalent.
- `/events/all` accepts a plant ID as `query.hydroPowerPlant` or `filter.hydroPowerPlant`, either directly or with `$eq`. Sorting accepts `time` and `-time`, including a one-element array. Explicit `page` or `pageSize` requests use an array response with pagination. They default to page 1 and 10 rows and accept up to 1,000 rows per page within the applicable row limit.
- Map and table accept `page` and `pageSize` from clients that paginate locally. Their responses include the complete bounded plant list. The table also accepts a validated `query.dateFrom` and `query.dateTo` pair as compatibility inputs. It computes the fixed today, week and month windows at Vilnius local midnight. Latest readings come from the highest observation ID.
- Map and table accept up to 1,000 plants. Map and unfiltered observation reads allow up to 300,000 observations. Unpaged reads for one plant allow up to 10,000 observations. A result above its limit returns `422`.
- The gateway allows two active data reads, with at most one map or observation read, and up to four waiting requests. It admits the oldest eligible request first, so a table or detail read can use the second slot while map or observation reads are waiting. A full queue or a 25-second wait returns a sanitized `503`. Admission starts a separate 25-second response deadline. Each slot stays occupied until the action settles and the response finishes or closes. `/ping` bypasses admission.
- PostgreSQL uses a 4-second per-statement limit for public reads and the adapter allows 3 seconds to acquire a connection. GIS requests have a 3-second deadline, a 2 MiB decoded body limit and a 1,000-feature limit. Missing GIS features leave the stored plant name available.

At 96 observations per plant per day, 100 plants produce 288,000 observations over 30 days and 297,600 over 31 days. One plant produces 2,976 over 31 days. All of these fit within the corresponding limits. The largest query reads at most 300,001 observation rows to detect overflow. A serialized observation has a fixed set of numeric and timestamp fields. Budgeting 256 bytes plus a separator per observation puts 300,000 observations at about 77 MB on the wire, plus up to 1,000 plants and 2 MiB of GIS fields. The gateway streams the completed map and observation arrays in chunks targeting 16 KiB, so it avoids allocating a second response-sized JSON string. Only one map or observation result is retained at a time, alongside at most one bounded table or detail result. Waiting reads hold small, bounded request metadata and allocate result rows only after admission. A synthetic PostgreSQL fixture with 300,000 observations, all three timestamps populated, and 100 GIS points completed as a 56.3 MB HTTP response in a Node 18 container limited to 512 MiB; peak process RSS was 308 MiB. This is a local sizing check rather than a guarantee of total process memory under other workloads.

## Tests

Run `yarn test` for synthetic HTTP and adapter tests. Tests stub GIS and ingestion fetches. The PostgreSQL suite runs when `HYDRO_TEST_PG_PORT` points to a fresh loopback test instance initialized with the database and user `hidro_api_test` and the fixture password `synthetic-fixtures`. It applies repository migrations and inserts its own synthetic rows. Run `yarn build` and `yarn lint` to check the application and source files.

## Deployment

### Production

To deploy the application to the production environment, create a new GitHub release:

1. Go to the repository's main page on GitHub.
2. Click on the "Releases" tab.
3. Click on the "Create a new release" button.
4. Provide a version number, such as `1.2.3`, and other relevant information.
5. Click on the "Publish release" button.

### Staging

The `main` branch of the repository is automatically deployed to the staging environment. Any changes pushed to the main
branch will trigger a new deployment.

### Development

To deploy any branch to the development environment use the `Deploy to Development` GitHub action.

## Contributing

Contributions are welcome! If you find any issues or have suggestions for improvements, please open an issue or submit a
pull request. For more information, see the [contribution guidelines](./CONTRIBUTING.md).

## License

This project is licensed under the [MIT License](./LICENSE).
