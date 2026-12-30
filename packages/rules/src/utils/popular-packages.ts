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
 * Real packages that sit one edit away from a popular name, per ecosystem.
 * Every entry silences the typosquat check for that name, so add one only after
 * confirming on that registry that the package exists and is a known project.
 */
export const KNOWN_NEIGHBORS: Readonly<Record<"npm" | "pypi", ReadonlySet<string>>> = {
  npm: new Set(["preact", "openapi", "color", "colors", "request", "vuex", "globby", "bcryptjs", "mysql", "tsup"]),
  pypi: new Set(["httpx2", "grequests", "tomli", "boto", "attr", "httpie", "flower", "treq"]),
};
