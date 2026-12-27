'use strict';

// Offline tests for the ping-meta action. The GitHub client and the Actions
// toolkit are replaced with recording fakes; nothing talks to GitHub.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ACTION = path.join(__dirname, '..', 'index.js');
const REPO = { owner: 'robotpy', repo: 'robotpy-wpilib' };
const PYPROJECT = '[tool.robotpy-build.metadata]\nname = "wpilib"\n';
const SETUP_CFG = '[metadata]\nname = wpilib-legacy\n';

function loadAction({ context, files, token = 'test-token', dispatchError }) {
    const calls = [];
    let settle;
    const settled = new Promise((resolve) => {
        settle = resolve;
    });
    const record = (name, payload) => calls.push({ name, payload });

    const core = {
        getInput(name) {
            record('getInput', name);
            return name === 'token' ? token : '';
        },
        setFailed(message) {
            record('setFailed', message);
            settle();
        },
        info(message) {
            record('info', message);
        },
    };

    // Deliberately shaped like the real @actions/github v5 client: only
    // octokit.rest exists, there is no legacy octokit.repos namespace.
    const octokit = {
        rest: {
            repos: {
                async getContent(params) {
                    record('getContent', params);
                    if (!(params.path in files)) {
                        const error = new Error(`missing ${params.path}`);
                        error.status = 404;
                        throw error;
                    }
                    const content = Buffer.from(files[params.path], 'utf8').toString('base64');
                    return { data: { content } };
                },
            },
            actions: {
                async createWorkflowDispatch(params) {
                    record('createWorkflowDispatch', params);
                    if (dispatchError) {
                        throw dispatchError;
                    }
                    settle();
                    return { status: 204 };
                },
            },
        },
    };

    const github = {
        context,
        getOctokit(tokenArg) {
            record('getOctokit', tokenArg);
            return octokit;
        },
    };

    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (request === '@actions/core') return core;
        if (request === '@actions/github') return github;
        return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[require.resolve(ACTION)];
    try {
        require(ACTION);
    } finally {
        Module._load = originalLoad;
    }
    return { calls, settled };
}

async function waitForAction(settled) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('action did not finish')), 1000);
    });
    await Promise.race([settled, timeout]);
    clearTimeout(timer);
}

function named(calls, name) {
    return calls.filter((call) => call.name === name);
}

test('tag push dispatches the robotpy-meta bump workflow with the package name and tag', async () => {
    const { calls, settled } = loadAction({
        context: { ref: 'refs/tags/2027.1.2', repo: REPO },
        files: { 'pyproject.toml': PYPROJECT },
    });

    await waitForAction(settled);

    assert.deepEqual(named(calls, 'createWorkflowDispatch'), [
        {
            name: 'createWorkflowDispatch',
            payload: {
                owner: 'robotpy',
                repo: 'robotpy-meta',
                workflow_id: 'bump.yml',
                ref: 'main',
                inputs: { package_name: 'wpilib', package_version: '2027.1.2' },
            },
        },
    ]);
    assert.deepEqual(named(calls, 'getInput'), [{ name: 'getInput', payload: 'token' }]);
    assert.deepEqual(named(calls, 'getOctokit'), [{ name: 'getOctokit', payload: 'test-token' }]);
    assert.deepEqual(named(calls, 'getContent'), [
        {
            name: 'getContent',
            payload: {
                owner: 'robotpy',
                repo: 'robotpy-wpilib',
                ref: '2027.1.2',
                path: 'pyproject.toml',
            },
        },
    ]);
    assert.deepEqual(named(calls, 'setFailed'), []);
});

test('falls back to setup.cfg when pyproject.toml has no robotpy-build metadata', async () => {
    const { calls, settled } = loadAction({
        context: { ref: 'refs/tags/2027.1.2', repo: REPO },
        files: { 'pyproject.toml': '[project]\nname = "wpilib"\n', 'setup.cfg': SETUP_CFG },
    });

    await waitForAction(settled);

    assert.deepEqual(
        named(calls, 'getContent').map((call) => call.payload.path),
        ['pyproject.toml', 'setup.cfg']
    );
    assert.deepEqual(named(calls, 'createWorkflowDispatch')[0].payload.inputs, {
        package_name: 'wpilib-legacy',
        package_version: '2027.1.2',
    });
    assert.deepEqual(named(calls, 'setFailed'), []);
});

test('falls back to setup.cfg when pyproject.toml is missing', async () => {
    const { calls, settled } = loadAction({
        context: { ref: 'refs/tags/2027.1.2', repo: REPO },
        files: { 'setup.cfg': SETUP_CFG },
    });

    await waitForAction(settled);

    assert.deepEqual(
        named(calls, 'getContent').map((call) => call.payload.path),
        ['pyproject.toml', 'setup.cfg']
    );
    assert.equal(named(calls, 'createWorkflowDispatch')[0].payload.inputs.package_name, 'wpilib-legacy');
});

for (const ref of ['refs/tags/2027.1.0b1', 'refs/tags/2027.1.0rc1', 'refs/tags/v2027.1.2', 'refs/heads/main']) {
    test(`ignores ${ref}`, async () => {
        const { calls } = loadAction({
            context: { ref, repo: REPO },
            files: { 'pyproject.toml': PYPROJECT },
        });

        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.deepEqual(calls, []);
    });
}

test('reports a workflow dispatch failure through setFailed', async () => {
    const { calls, settled } = loadAction({
        context: { ref: 'refs/tags/2027.1.2', repo: REPO },
        files: { 'pyproject.toml': PYPROJECT },
        dispatchError: new Error('workflow bump.yml was not found'),
    });

    await waitForAction(settled);

    assert.deepEqual(named(calls, 'setFailed'), [
        { name: 'setFailed', payload: 'workflow bump.yml was not found' },
    ]);
});

test('reports missing package metadata through setFailed', async () => {
    const { calls, settled } = loadAction({
        context: { ref: 'refs/tags/2027.1.2', repo: REPO },
        files: { 'pyproject.toml': '[project]\nname = "wpilib"\n' },
    });

    await waitForAction(settled);

    assert.deepEqual(named(calls, 'setFailed'), [
        { name: 'setFailed', payload: 'missing setup.cfg' },
    ]);
    assert.deepEqual(named(calls, 'createWorkflowDispatch'), []);
});
