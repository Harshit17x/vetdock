/**
 * Widely used package names that typosquatters imitate. The list is a static
 * snapshot (no network): it only needs to contain the names a squatter would
 * copy, not every popular package.
 */
export const POPULAR_NPM: readonly string[] = [
  "react", "react-dom", "next", "vue", "nuxt", "svelte", "angular", "express", "fastify", "koa", "hono",
  "axios", "lodash", "lodash-es", "underscore", "moment", "dayjs", "date-fns", "luxon", "chalk", "commander",
  "yargs", "inquirer", "dotenv", "cross-env", "nodemon", "typescript", "eslint", "prettier", "webpack",
  "vite", "rollup", "esbuild", "babel-core", "@babel/core", "jest", "vitest", "mocha", "chai", "sinon",
  "cypress", "playwright", "puppeteer", "jsonwebtoken", "bcrypt", "bcryptjs", "passport", "cookie-parser",
  "body-parser", "cors", "helmet", "morgan", "winston", "pino", "debug", "uuid", "nanoid", "zod", "yup",
  "joi", "ajv", "mongoose", "mongodb", "mysql", "mysql2", "pg", "sequelize", "typeorm", "prisma",
  "@prisma/client", "drizzle-orm", "knex", "redis", "ioredis", "socket.io", "socket.io-client", "ws",
  "graphql", "apollo-server", "@apollo/client", "stripe", "openai", "@anthropic-ai/sdk", "langchain",
  "@supabase/supabase-js", "firebase", "firebase-admin", "aws-sdk", "@aws-sdk/client-s3", "tailwindcss",
  "postcss", "autoprefixer", "sass", "styled-components", "@emotion/react", "framer-motion", "three",
  "d3", "chart.js", "recharts", "redux", "@reduxjs/toolkit", "react-redux", "zustand", "jotai", "mobx",
  "react-router", "react-router-dom", "@tanstack/react-query", "swr", "react-hook-form", "formik",
  "classnames", "clsx", "tailwind-merge", "lucide-react", "@radix-ui/react-dialog", "sharp", "multer",
  "nodemailer", "node-fetch", "cheerio", "jsdom", "rimraf", "glob", "minimist", "semver", "colors",
  "request", "async", "bluebird", "rxjs", "immer", "ramda", "qs", "form-data", "electron", "react-native",
  "expo", "@modelcontextprotocol/sdk", "next-auth", "@clerk/nextjs", "@auth/core", "resend", "twilio",
  "@vercel/analytics", "ethers", "web3", "crypto-js", "jose", "argon2", "express-session", "http-proxy",
  "concurrently", "husky", "lint-staged", "ts-node", "tsx", "turbo", "lerna", "nx",
];

export const POPULAR_PYPI: readonly string[] = [
  "requests", "urllib3", "numpy", "pandas", "scipy", "matplotlib", "seaborn", "scikit-learn", "tensorflow",
  "torch", "torchvision", "keras", "transformers", "datasets", "tokenizers", "huggingface-hub", "openai",
  "anthropic", "langchain", "langchain-core", "langchain-openai", "llama-index", "tiktoken", "flask",
  "django", "fastapi", "starlette", "uvicorn", "gunicorn", "pydantic", "sqlalchemy", "alembic", "psycopg2",
  "psycopg2-binary", "psycopg", "pymongo", "redis", "celery", "boto3", "botocore", "aiohttp", "httpx",
  "beautifulsoup4", "lxml", "selenium", "playwright", "scrapy", "pillow", "opencv-python", "python-dotenv",
  "pyyaml", "toml", "click", "typer", "rich", "colorama", "tqdm", "pytest", "black", "flake8", "mypy",
  "ruff", "isort", "jinja2", "werkzeug", "itsdangerous", "cryptography", "pyjwt", "bcrypt", "passlib",
  "paramiko", "setuptools", "wheel", "pip", "six", "attrs", "python-dateutil", "pytz", "certifi",
  "charset-normalizer", "idna", "jsonschema", "marshmallow", "stripe", "supabase", "firebase-admin",
  "google-cloud-storage", "streamlit", "gradio", "jupyter", "notebook", "ipython", "networkx", "sympy",
  "nltk", "spacy", "xgboost", "lightgbm", "mcp", "fastmcp", "discord-py", "python-telegram-bot", "tweepy",
  "web3", "docker", "kubernetes", "pymysql", "mysqlclient", "sqlmodel", "loguru", "orjson", "ujson",
];

/**
 * Real packages that sit one edit away from a popular name. They are
 * legitimate in their own right and must never be reported as typos.
 */
export const KNOWN_NEIGHBORS: ReadonlySet<string> = new Set([
  "preact", "openapi", "expresso", "color", "colors", "request", "requests", "mocha", "mochas",
  "chai", "nodemon", "vue", "vuex", "redux", "pg", "pino", "ws", "jose", "joi", "yup", "swr", "nx",
  "d3", "qs", "tsx", "tsup", "esbuild", "rollup", "moment", "momentjs", "async", "react-native",
  "next", "nuxt", "hono", "koa", "zod", "glob", "globby", "chalk", "debug", "uuid", "sass", "less",
  "typer", "click", "rich", "toml", "tomli", "attrs", "attr", "six", "mcp", "httpx", "httpie",
  "django", "flask", "pandas", "numpy", "scipy", "torch", "keras", "black", "isort", "ruff", "mypy",
  "pytest", "redis", "redis-py", "docker", "boto", "boto3", "botocore", "jinja2", "jinja", "lxml",
  "spacy", "nltk", "tqdm", "pillow", "pyyaml", "yaml", "dotenv", "react", "react-dom", "lodash",
  "underscore", "axios", "pydantic", "sqlmodel", "playwright", "selenium", "stripe", "openai",
  "argon2", "bcrypt", "bcryptjs", "jsonwebtoken", "uvicorn", "gunicorn", "celery", "flower",
  "pymysql", "mysql", "mysql2", "web3", "ethers", "immer", "ramda", "rxjs", "three", "sharp",
  "multer", "cheerio", "jsdom", "rimraf", "semver", "minimist", "husky", "turbo", "lerna",
  // Real forks / successors one edit away from a popular name.
  "httpx2", "pydantic2", "redis2", "pg-native", "uvicorn2", "grequests", "treq", "aiohttp", "urllib3",
]);
