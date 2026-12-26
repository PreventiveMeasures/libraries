import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { jsonSpecJson } from '../src/podspec/json.js'
import { podspecJson } from '../src/podspec/read.js'

// Each fixture is a podspec in the form read, with the JSON CocoaPods 1.16.2 itself writes of it beside it,
// Specification.from_file(...).to_pretty_json, by a Ruby whose json writes an empty list over lines.
const FIXTURES = fileURLToPath(new URL('fixtures/podspecs/', import.meta.url))
const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)
const convert = (source, files = {}, context = undefined) => podspecJson('/pod/Name.podspec', source, { read: (path) => files[path] }, 'pods["Name"]', context).forms
const spec = (body, before = '') => `${before}Pod::Spec.new do |s|\n  s.name = 'Name'\n${body}end\n`

describe('podspecJson', () => {
  for (const path of ['Plain/ios/Plain.podspec', 'Rich/Rich.podspec']) {
    it(`reads ${path} as CocoaPods does`, () => {
      const [lines, compact] = podspecJson(`${FIXTURES}${path}`, read(`${FIXTURES}${path}`), { read }, path).forms
      const expected = read(`${FIXTURES}${path}.json`)
      assert.equal(lines, expected)
      assert.equal(compact, expected.replaceAll(/\[\n\n\s*\]/gu, '[]').replaceAll(/\{\n\s*\}/gu, '{}'))
    })
  }

  it('writes what a podspec says in its order, every platform where it names none', () => {
    const [, json] = convert(spec("  s.version = '1.0'\n  s.frameworks = 'A', 'B'\n  s.ios.frameworks = %w(C)\n  s.summary = <<~TEXT\n    Two\n      lines.\n  TEXT\n"))
    assert.deepEqual(JSON.parse(json), { name: 'Name', version: '1.0', frameworks: ['A', 'B'], ios: { frameworks: ['C'] }, summary: 'Two\n  lines.', platforms: { osx: null, ios: null, tvos: null, visionos: null, watchos: null } })
    assert.deepEqual(Object.keys(JSON.parse(json)), ['name', 'version', 'frameworks', 'ios', 'summary', 'platforms'])
  })

  it('names the platforms as CocoaPods does, whichever way the podspec writes them', () => {
    const platforms = (value) => JSON.parse(convert(spec(`  s.platforms = ${value}\n`))[1]).platforms
    assert.deepEqual(platforms("{ :macos => '10.13', :iOS => '9.0', 'xrOS' => '1.0' }"), { osx: '10.13', ios: '9.0', visionos: '1.0' })
    assert.deepEqual([platforms("'macos'"), Object.keys(platforms(':ios'))], [{ osx: null }, ['osx', 'ios', 'tvos', 'visionos', 'watchos']], 'a symbol by itself is no platform')
    assert.throws(() => platforms("{ :android => '1' }"), /its podspec names the platform "android"/u)
  })

  it('keeps a hash as it was where it was given, but the lists in it as they come to be', () => {
    const body = "  list = ['a']\n  inner = { 'B' => '1' }\n  config = { 'A' => inner, 'L' => list }\n  s.pod_target_xcconfig = config\n  inner['B'] = '0'\n  config['A'] = '2'\n  list << 'b'\n  config['C'] = '3'\n  s.subspec 'Core' do |ss|\n    ss.pod_target_xcconfig = config\n  end\n"
    const { pod_target_xcconfig: root, subspecs: [core] } = JSON.parse(convert(spec(body))[1])
    assert.deepEqual([root, core.pod_target_xcconfig], [{ A: { B: '1' }, L: ['a', 'b'] }, { A: '2', L: ['a', 'b'], C: '3' }])
  })

  it("takes the indentation off a text by Ruby's lines and its white space", () => {
    const description = (text) => JSON.parse(convert(spec(`  s.description = <<-DESC\n${text}\n  DESC\n`))[1]).description
    assert.equal(description('    One\n\u3000\u3000Two\n    three'), 'One\n\u3000\u3000Two\n    three', 'a full-width space is no indentation, but a character')
    assert.equal(description('    \u3000One\n    \u3000Two'), '\u3000One\n\u3000Two')
    assert.equal(description('    One\u2028  two\n    three'), 'One\u2028  two\nthree', 'a line separator begins no line')
    assert.equal(description('    One\u2028    two\n    three'), 'One\u2028    two\nthree')
  })

  it('tells a test spec from a library in a JSON podspec by its test_type, not by its list', () => {
    const written = (lists) => {
      const { platforms: _all, ...hash } = JSON.parse(jsonSpecJson(JSON.stringify({ name: 'Name', ...lists }))[1])
      return hash
    }
    const [plain, unit] = [{ name: 'Tests', source_files: 'a' }, { name: 'Unit', test_type: 'unit' }]
    assert.deepEqual(written({ testspecs: [plain], subspecs: [unit] }), { name: 'Name', testspecs: [unit], subspecs: [plain] })
    assert.deepEqual(written({ testspecs: [unit], appspecs: [{ ...unit, name: 'App' }], subspecs: [plain] }), { name: 'Name', testspecs: [unit], appspecs: [{ ...unit, name: 'App' }], subspecs: [plain] })
  })

  it('reads a file from the directory of the podspec, a package.json as what it says', () => {
    const files = { '/pod/package.json': '{ "version": "2.0.0", "author": { "name": "A" } }', '/package.json': '{ "version": "3.0.0" }' }
    const body = "  s.version = package['version']\n  s.authors = package['author']\n  s.homepage = package['homepage']\n"
    const parsed = (call) => JSON.parse(convert(spec(body, `require 'json'\npackage = JSON.parse(File.read(${call}))\n`), files)[1])
    assert.deepEqual([parsed("File.join(__dir__, 'package.json')").version, parsed("'package.json'").authors, parsed("File.expand_path('../package.json', __dir__)").version, parsed("File.join(File.dirname(__FILE__), 'package.json')").homepage], ['2.0.0', { name: 'A' }, '3.0.0', null])
    assert.equal(JSON.parse(convert(spec("  s.prepare_command = File.read('../scripts/prepare.sh')\n  s.summary = File.read('note.txt').strip\n"), { '/scripts/prepare.sh': 'make\n', '/pod/note.txt': ' A note.\n' })[1]).prepare_command, 'make')
    assert.throws(() => parsed("'LICENSE'"), /its podspec reads \/pod\/LICENSE, which is not there/u)
    assert.throws(() => convert(spec('', "package = JSON.parse(File.read('note.txt'))\n"), { '/pod/note.txt': 'A note.' }), /its podspec reads as JSON what is not/u)
    assert.throws(() => parsed("'missing/package.json'"), /its podspec reads \/pod\/missing\/package\.json, which is not there/u)
  })

  it('reads a hash written without its spaces, and tells a symbol from a `:` after a value', () => {
    const body = "  url = 'c'\n  yes = true\n  s.source = {:http=>'a', :sha256=>\"b\", git:\"c\", tag:url, \"commit\":\"d\", branch: yes ? url:\"e\", type: yes ? 'f':\"g\", flatten: !yes ? :a : :b, path: yes ? :ab:'c'}\n  s.summary = [:a==:a, :a!=:a].join(' ')\n"
    const { source, summary } = JSON.parse(convert(spec(body))[1])
    assert.deepEqual([source, summary], [{ http: 'a', sha256: 'b', git: 'c', tag: 'c', commit: 'd', branch: 'c', type: 'f', flatten: 'b', path: 'ab' }, 'true false'])
  })

  it('reads on from a line that ends with what needs a value', () => {
    const body = "  s.summary =\n    'a' + # and\n\n    'b' +\n    'c' if 1 <\n    2\n  s.source_files = ['a', 'b'] -\n    ['b']\n  s.homepage = 'a' ==\n    'a' ? 'same' :\n    'other'\n"
    const { summary, source_files: files, homepage } = JSON.parse(convert(spec(body))[1])
    assert.deepEqual([summary, files, homepage], ['abc', ['a'], 'same'])
  })

  it('reads the line ends and the byte order mark of an editor on Windows as Ruby does', () => {
    const body = '  s.description = <<-DESC\n    One\n    two\n  DESC\n  s.summary = "a \\\n    b\nc"\n  s.homepage = \\\n    \'d\'\n\f\n'
    const [, json] = convert(spec(body))
    const { description, summary, homepage } = JSON.parse(json)
    assert.deepEqual([description, summary, homepage], ['One\ntwo', 'a     b\nc', 'd'])
    assert.equal(convert(`\uFEFF${spec(body).replaceAll('\n', '\r\n')}`)[1], json)
    assert.throws(() => convert(spec('  s.summary = "a \\\n b"\n  use_helper(s)\n')), /line 5: `use_helper`/u)
  })

  it('has the name of a specification by its block alone, and in a subspec the whole name and the version of the root', () => {
    const body = "  s.version = '1.0'\n  s.subspec 'Core' do |s|\n    s.subspec :Deep do |s|\n      s.source_files = \"#{s.name}/#{s.version}\"\n    end\n    s.source_files = s.name\n  end\n  s.summary = s.name\n"
    const { summary, subspecs: [core] } = JSON.parse(convert(spec(body))[1])
    assert.deepEqual([summary, core], ['Name', { name: 'Core', source_files: 'Name/Core', subspecs: [{ name: 'Deep', source_files: 'Name/Core/Deep/1.0' }] }])
    assert.throws(() => convert(spec("  s.info_plist = { 'A' => text }\n  s.subspec 'Core' do |s|\n    text << 'b'\n  end\n", "text = 'a'\n")), /line 6: a `<<` to a text/u)
  })

  it('refuses what is not in the form, by its line', () => {
    for (const [source, message] of [
      [spec("  while ENV['X']\n  end\n"), /line 3: `while`/u],
      [spec("  s.version = ENV['A'] === '1' ? '1' : '2'\n"), /line 3: `===`/u],
      [spec("  s.version = ENV.fetch('A')\n"), /line 3: `\.` where `\[` is expected/u],
      [spec("  s.version = `git describe`\n"), /line 3: ``git describe``/u],
      [spec("  s.version = '1.0'.upcase\n"), /line 3: `\.` after a statement/u],
      [spec('  use_helper(s)\n'), /line 3: `use_helper`/u],
      [spec("  s.source_files = Dir['ios/*']\n"), /line 3: `\[` where `\.` is expected/u],
      [spec("  s.source_files = Dir.glob('ios/*')\n"), /line 3: the call `Dir\.glob`/u],
      [spec("  s.unknown = 1\n"), /line 3: the attribute "unknown"/u],
      [spec("  s.version = 1.5\n"), /line 3: a number with a fraction/u],
      [spec("  s.ios.name = 'Other'\n"), /line 3: "name" set for a platform/u],
      [spec("  s.dependency 'A', :path => '../a'\n"), /line 3: `=>` after a statement/u],
      [spec('  s.summary = "#{@ivar}"\n'), /line 3: `@ivar`/u],
      [spec("  s.summary = %q(a)\n"), /line 3: a `%q` literal/u],
      [spec('  s.summary = "\\033[1m"\n'), /line 3: the escape `\\0`/u],
      [spec("  \u00A0s.summary = 'a'\n"), /line 3: `\u00A0s\.summary`/u],
      [spec("  if ENV['A'] == '1' or ENV['B'] == '1'\n    s.summary = 'a'\n  end\n"), /line 3: `or` after a condition/u],
      [spec("  unless s.name.match?('RN')\n    s.summary = 'a'\n  end\n"), /line 3: `\.` after a condition/u],
      [spec("  if s.name == 'A'\n  elsif s.name =~ 'N'\n  end\n"), /line 4: `=~`/u],
      [spec("  if s.name == 'A'\n  elsif s.name and false\n  end\n"), /line 4: `and` after a condition/u],
      [spec('', "require 'shellwords'\n"), /line 1: `require`/u],
      [spec('', 'def helper; end\n'), /line 1: `def`/u],
      [`${spec('')}puts 'done'\n`, /line 4: more after the specification/u],
      ["Pod::Spec.new do |s|\n  s.version = '1'\nend\n", /its podspec gives no name/u],
    ]) assert.throws(() => convert(source), (error) => error.name === 'PodError' && message.test(error.message), source)
  })

  it('reads the branch of a condition that holds, by the environment it is given', () => {
    const body = `  if ENV['MODE'] == 'a' then
    s.summary = 'A'
  elsif ENV['MODE'] == 'b' && !ENV['OFF']
    s.summary = 'B'
  else
    s.summary = ENV['MODE'] != nil || ENV['OFF'] ? 'other' : 'none'
  end
  unless debug
    s.frameworks = flags.join(' ')
  end
  s.requires_arc = true unless ENV['MODE']
  s.libraries = 'c++' if (ENV['MODE'] == 'a' || ENV['MODE'] == 'b') && s.respond_to?(:visionos)
`
    const before = "debug = ENV['DEBUG'] == '1'\nflags = ['-DA']\nflags << '-DB' if debug\nif debug\n  flags << '-DC'\nend\n"
    const by = (env) => {
      const { forms, conditions } = podspecJson('/pod/Name.podspec', spec(body, before), () => undefined, 'pods["Name"]', { env: new Map(Object.entries(env)), prebuilt: {} })
      const said = JSON.parse(forms[1])
      return [Object.fromEntries(['summary', 'frameworks', 'requires_arc', 'libraries'].filter((key) => key in said).map((key) => [key, said[key]])), conditions]
    }
    assert.deepEqual(by({}), [{ summary: 'none', frameworks: '-DA', requires_arc: true }, ['DEBUG not set', 'MODE not set', 'OFF not set']])
    assert.deepEqual(by({ MODE: 'a', OFF: null })[0], { summary: 'A', frameworks: '-DA', libraries: 'c++' })
    assert.deepEqual(by({ MODE: 'b', DEBUG: '0' }), [{ summary: 'B', frameworks: '-DA', libraries: 'c++' }, ['DEBUG=0', 'MODE=b', 'OFF not set']])
    assert.deepEqual(by({ MODE: 'b', OFF: '' })[0], { summary: 'other', frameworks: '-DA', libraries: 'c++' })
    assert.deepEqual(by({ MODE: 'c', DEBUG: '1' })[0], { summary: 'other' })
  })

  it('passes over the branch that does not hold, whatever is in it, and refuses what it comes to', () => {
    const body = "  if ENV['X']\n    Pod::UI.puts `tput cols` + /x/ if tty? { |io| io.end }\n    s.dependency 'A' unless a?\n    list.each do |one|\n      puts one\n    end\n  else\n    s.summary = 'B'\n  end\n"
    assert.throws(() => convert(spec(body)), /line 4: `\/x\/`/u, 'what is no word of a podspec is not passed over')
    const passable = body.replace(' + /x/', '')
    const blocks = "  if ENV['X']\n    a = x ? b.select do |c|\n      c\n    end : []\n    d = x ? if y then 1 else 2 end : { end: 1, if: 2 }\n    e(do:1)\n    f = %w(a\n      b) if y\n    g = 'a' \\\n      unless y\n  end\n  s.summary = 'C'\n"
    assert.equal(JSON.parse(convert(spec(blocks))[1]).summary, 'C', 'a word is a key only where its `:` is right after it')
    assert.equal(JSON.parse(convert(spec(passable))[1]).summary, 'B')
    assert.throws(() => convert(spec(passable), {}, { env: new Map([['X', '1']]), prebuilt: {} }), /line 4: `tty\?`/u)
    for (const [source, message] of [
      [spec("  if ENV['X']\n    while true\n    end\n  end\n"), /line 4: `while` where a condition does not hold/u],
      [spec("  if ENV['X']\n    s.summary = 'A'\n"), /line 6: `end of file`/u],
      [spec('', "if ENV['X']\n  a = 1\n"), /line 6: a condition, or a block, without its end/u],
      [spec("  s.summary = `uname`\n"), /line 3: ``uname``/u],
      [spec("  s.summary = ['a'] != ['b'] ? 'A' : 'B'\n"), /line 3: a `!=` of what is no text/u],
      [spec("  s.summary = 'a' << 'b'\n"), /line 3: `<<` after a statement/u],
      [spec("  s.summary = name\n", "name = 'a'\nother = [name]\nname << 'b'\n"), /line 3: a `<<` to a text that may not be added to, or that something else may have/u],
      [spec("  s.summary = name\n", "# frozen_string_literal: true\nname = 'a'\nname << 'b'\n"), /line 3: a `<<` to a text that may not be added to/u],
      [spec("  s.summary = name\n", "name = 1\nname << 'b'\n"), /line 2: a `<<` to what is no list/u],
      [spec("  s.summary = ENV['X'] ? list.concat(['b']).join : 'A'\n", "list = ['a']\n"), /line 4: a change in the side of a condition that is not taken/u],
      [spec("  s.summary = ENV['X'] && install_modules_dependencies(s)\n"), /line 3: `install_modules_dependencies` is React Native's/u],
      [spec("  s.summary = 'A' if respond_to?(:install_modules_dependencies)\n"), /line 3: `\)` where `,` is expected/u],
      [spec("  s.summary = 'A' if defined?(use_helper)\n"), /line 3: `defined\?` of `use_helper`/u],
    ]) assert.throws(() => convert(source), (error) => error.name === 'PodError' && message.test(error.message), source)
  })
})
