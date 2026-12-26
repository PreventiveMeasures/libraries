import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'

import { loadFile } from '../src/load.js'

const require = createRequire(import.meta.url)
const stripFlow = (source) => require('flow-remove-types')(source, { all: true, removeEmptyImports: true }).toString()

for (const name of ['esbuild', 'esbuild-0.25']) {
  const esbuild = require(name)
  describe(`loading for Babel with ${name}`, () => {
    const load = async (contents, options = {}, file = '/app/index.js') => {
      const transformed = []
      let input
      const result = await loadFile({
        projectRoot: '/app',
        esbuild: { ...esbuild, transform: (code, flags) => (transformed.push(code), esbuild.transform(code, flags)) },
        stripFlow,
        babel: (code, path, without) => (input = { code, path, without }, code),
        babelPlugins: () => new Map([['syntax-flow', {}]]),
        ...options,
      }, file, contents)
      return { result, input, transformed }
    }

    it('parses ordinary JavaScript and stripped, annotated Flow only once before Babel', async () => {
      for (const source of ['export const value = <Text>hello</Text>\n', '// @flow\nexport const value: number = 42\n']) {
        const { result, input, transformed } = await load(source)
        assert.equal(transformed.length, 1)
        assert.equal(result.contents, input.code)
        assert.equal(input.path, '/app/index.js')
        assert.ok(input.without.includes('syntax-flow'))
        assert.ok(!input.code.includes(': number'))
      }
    })

    it("keeps an ES module's top-level `this` the global object, but where the config's CommonJS makes it undefined", async () => {
      const loaded = async (file, options) => (await load('export const top = this\n', { babelPlugins: () => new Map([['transform-modules-commonjs', options]]) }, file)).input.code
      for (const file of ['/app/index.js', '/app/index.ts']) {
        assert.equal(await loaded(file, { allowTopLevelThis: true }), 'export const top = globalThis;\n')
        assert.equal(await loaded(file, {}), 'export const top = void 0;\n')
      }
    })

    it('has each name as the source has it where esbuild numbers one that shadows another, at the same columns', async () => {
      const loaded = async (file, source) => (await load(source, {}, file)).input.code
      assert.equal(await loaded('/app/index.js', 'const Row = memo(function Row() { return Row })\nconst a = () => { const Row = () => <Row />; return Row }\n'), 'const Row = memo(function Row () {\n  return Row ;\n});\nconst a = () => {\n  const Row  = () => <Row  />;\n  return Row ;\n};\n')
      // Of a longer word that the numbered name begins, too.
      assert.equal(await loaded('/app/index.js', 'const Row = memo(function Row() {})\nRow.Row2D = 1\n'), 'const Row = memo(function Row () {\n});\nRow.Row2D = 1;\n')
      // A namespace's own variable is numbered too, and would then be the N of g.
      assert.match(await loaded('/app/index.ts', 'namespace N { export const v = 1; export function g() { const N = 2; return [N, v] } }\nfunction h() { const N = 3 }\n'), /\(\(N2\) => \{\n {2}N2\.v = 1;\n {2}function g\(\) \{\n {4}const N3 = 2;\n {4}return \[N3, N2\.v\];/u)
    })

    it('still detects and strips Flow without a pragma', async () => {
      const { input } = await load('export const value: number = 42\n')
      assert.match(input.code, /export const value = 42/u)
      assert.ok(input.without.includes('syntax-flow'))
    })

    it('lowers TSX without a JSX opener once, dropping type-only React use and preserving code and maps', async () => {
      const source = "import React from 'react'\nexport type Element = React.ReactElement\nexport const value: number = 42\n"
      const path = '/app/index.tsx'
      for (const sourcemap of [false, true]) {
        const { result, input, transformed } = await load(source, { sourcemap }, path)
        const expected = await esbuild.transform(source, {
          loader: 'tsx', jsx: 'preserve', sourcefile: path, logLevel: 'silent',
          supported: { 'class-static-blocks': false, using: false, decorators: false },
          tsconfigRaw: { compilerOptions: { useDefineForClassFields: false } },
          ...(sourcemap && { sourcemap: 'external' }),
        })
        const code = sourcemap ? `${expected.code}//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(expected.map).toString('base64')}\n` : expected.code
        assert.deepEqual(transformed, [source])
        assert.equal(result.contents, code)
        assert.equal(input.code, code)
        assert.ok(!expected.code.includes('react'))
      }
    })

    it('still distinguishes JSX from generic syntax in TSX before deciding whether to retain React', async () => {
      const cases = [
        ['export const view = () => <Text>hello</Text>', 2, true],
        ['export const identity = <T,>(value: T) => value', 3, false],
      ]
      for (const [body, count, react] of cases) {
        const { input, transformed } = await load(`import React from 'react'\n${body}\n`, {}, '/app/index.tsx')
        assert.equal(transformed.length, count)
        assert.equal(input.code.includes('from "react"'), react)
      }
    })

    it("locates an error of flow-parser's or Babel's by bytes, as esbuild's own are", async () => {
      const source = "/** @jsx h */\rconst s = '日本'; let t = s s\r\n"
      const located = { file: 'index.js', line: 2, column: 30, lineText: "const s = '日本'; let t = s s" }
      const failing = () => {
        throw Object.assign(new Error('Missing semicolon.'), { loc: { line: 2, column: 26 } })
      }
      for (const options of [{ babel: null }, { babel: failing }]) assert.deepEqual((await load(source, options)).result.errors.map(({ location }) => location), [located])
      // Of a plugin's, of other text it parsed.
      const elsewhere = () => {
        throw Object.assign(new Error('Syntax Error.'), { loc: { line: 9, column: 3 } })
      }
      assert.deepEqual((await load(source, { babel: elsewhere })).result.errors, [{ text: 'Babel: Syntax Error.', location: { file: 'index.js', line: 9, column: 3 } }])
    })

    it('leaves executable Flow and its pragma to the Babel config', async () => {
      const source = '// @flow\nenum Status { Ready, Done }\nexport const status: Status = Status.Ready\n'
      const { input } = await load(source)
      assert.equal(input.code, source)
      assert.ok(!input.without.includes('syntax-flow'))
    })

    it('preserves JSX pragmas, Flow calls without a stripper, decorators and codegen types', async () => {
      const cases = [
        ['/** @jsx h */\nexport const view = <Text />\n', {}],
        ['// @flow\nexport const value = f<T>(x)\n', { stripFlow: null }],
        ['class Model { @field title }\nexport default Model\n', {}],
        ["export default codegenNativeComponent<Props>('View')\n", {}],
      ]
      for (const [source, options] of cases) {
        const { input } = await load(source, options)
        assert.equal(input.code, source)
        assert.ok(!input.without.includes('syntax-flow'))
      }
    })

    it('looks for a call with type arguments past a banner of slashes in linear time', async () => {
      // From short, for a regexp that backtracks exponentially to fail there and not hang.
      for (const length of [...Array.from({ length: 25 }, (_, i) => 16 + i), 80]) {
        const banner = '/'.repeat(length)
        const source = `// @flow\ntype Names = Array<string>\n${banner}\n// Constants\n${banner}\n`
        const start = cpuUsage()
        await load(source, { stripFlow: null })
        const { user, system } = cpuUsage(start)
        assert.ok(user + system < 1_000_000, `${(user + system) / 1000} ms at ${length}`)
        const call = `${source}f<T>\n${banner}\n(x)\n`
        assert.equal((await load(call, { stripFlow: null })).input.code, call)
      }
    })

    it('hands Babel non-ASCII text as written, not as escapes, so plugins reading template literals see the source', async () => {
      const text = 'can’t be disabled…'
      for (const [file, source] of [['/app/index.ts', `export const label = (x: string): string => t(\`\${x} ${text}\`)\n`], ['/app/index.js', `class A { static { t(\`\${x} ${text}\`) } }\n`]]) {
        const { input } = await load(source, {}, file)
        assert.ok(input.code.includes(text), input.code)
        assert.doesNotMatch(input.code, /\\u[\da-f]{4}/iu)
      }
    })

    it('lets Babel report unsupported syntax using the original source', async () => {
      const source = 'export const value = (\n'
      const { input } = await load(source)
      assert.equal(input.code, source)
      assert.ok(!input.without.includes('syntax-flow'))
    })
  })
}
