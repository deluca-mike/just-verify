#!/usr/bin/env node
import { runCli } from './cli.ts';

runCli().then(
    (code) => {
        process.exitCode = code;
    },
    (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.exitCode = 1;
    }
);
