/* eslint-disable @typescript-eslint/no-non-null-assertion */
import { describe, expect, it } from 'vite-plus/test'

import {
  buildDatasetJsonSchema,
  Case,
  ConfusionMatrixEvaluator,
  Contains,
  Dataset,
  decodeEvaluator,
  decodeReportEvaluator,
  decodeSpec,
  encodeEvaluatorSpec,
  Equals,
  EqualsExpected,
  Evaluator,
  IsInstance,
  MaxDuration,
  parseYaml,
  registerEvaluator,
  ReportEvaluator,
  stringifyYaml,
} from '../../evals'

function evaluatorBranches(schema: Record<string, unknown>, name: string): Record<string, unknown>[] {
  const properties = schema['properties'] as { evaluators: { items: { anyOf: Record<string, unknown>[] } } }
  return properties.evaluators.items.anyOf.filter((branch) => branch['const'] === name || Object.hasOwn(branch['properties'] ?? {}, name))
}

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

// Narrows with `instanceof`, so the assertion fails clearly and no type cast is needed.
function expectInstance<T>(value: unknown, ctor: abstract new (...args: never[]) => T): T {
  expect(value).toBeInstanceOf(ctor)
  if (!(value instanceof ctor)) {
    throw new TypeError(`expected an instance of ${ctor.name}`)
  }
  return value
}

describe('EvaluatorSpec encoding', () => {
  it('null toJSON → bare string', () => {
    expect(encodeEvaluatorSpec(new EqualsExpected())).toBe('EqualsExpected')
  })

  it('single non-dict positional → short form', () => {
    expect(encodeEvaluatorSpec(new Equals({ value: 1 }))).toEqual({ Equals: 1 })
  })

  it('single dict-valued positional uses long form to preserve round-trip', () => {
    // value is an object — short form { Equals: { foo: 1 } } would be ambiguous with kwargs
    expect(encodeEvaluatorSpec(new Equals({ value: { foo: 1 } }))).toEqual({ Equals: { value: { foo: 1 } } })
  })

  it('multi-key kwargs → long form', () => {
    expect(encodeEvaluatorSpec(new Contains({ asStrings: true, value: 'foo' }))).toEqual({
      Contains: { as_strings: true, value: 'foo' },
    })
  })

  it('decodeSpec parses bare string', () => {
    expect(decodeSpec('EqualsExpected')).toEqual({ arguments: null, name: 'EqualsExpected' })
  })

  it('decodeSpec parses single-positional short form into argument array', () => {
    expect(decodeSpec({ Equals: 1 })).toEqual({ arguments: [1], name: 'Equals' })
  })

  it('round-trips an evaluator whose only argument is a list', () => {
    // The short form `{Equals: [1, 2]}` would decode as the multi-positional form, so a list
    // argument has to encode long even though it is a single argument.
    const encoded = encodeEvaluatorSpec(new Equals({ value: [1, 2] }))

    expect(encoded).toEqual({ Equals: { value: [1, 2] } })
    expect(decodeSpec(encoded)).toEqual({ arguments: { value: [1, 2] }, name: 'Equals' })

    const decoded = expectInstance(decodeEvaluator(encoded, new Map([['Equals', Equals]]), new Map([['Equals', 'value']])), Equals)
    expect(decoded.value).toEqual([1, 2])
  })

  it('decodeSpec parses kwargs long form', () => {
    expect(decodeSpec({ Contains: { value: 'foo' } })).toEqual({ arguments: { value: 'foo' }, name: 'Contains' })
  })

  it('decodeSpec rejects malformed encodings and preserves explicit null positional values', () => {
    expect(() => decodeSpec(null)).toThrow('Invalid evaluator encoding: null')
    expect(() => decodeSpec(1)).toThrow('Invalid evaluator encoding: 1')
    expect(() => decodeSpec({})).toThrow('Evaluator encoding must be a single-key object (got keys: )')
    expect(() => decodeSpec({ A: 1, B: 2 })).toThrow('Evaluator encoding must be a single-key object (got keys: A, B)')
    expect(decodeSpec({ MaybeNull: null })).toEqual({ arguments: [null], name: 'MaybeNull' })
  })

  it('decodeEvaluator constructs from map/object registries and reports unknown names', () => {
    class PairEvaluator extends Evaluator {
      static override evaluatorName = 'PairEvaluator'
      readonly left: string
      readonly right: number

      constructor(left: string, right: number) {
        super()
        this.left = left
        this.right = right
      }
      evaluate(): boolean {
        return this.left === 'x' && this.right === 2
      }
    }

    class ValueEvaluator extends Evaluator {
      static override evaluatorName = 'ValueEvaluator'
      readonly value: unknown
      constructor(opts: { value: unknown }) {
        super()
        this.value = opts.value
      }
      evaluate(): boolean {
        return true
      }
    }

    const pair = expectInstance(
      decodeEvaluator({ PairEvaluator: ['x', 2] }, new Map([['PairEvaluator', PairEvaluator as never]]), new Map()),
      PairEvaluator
    )
    expect(pair.evaluate()).toBe(true)

    const value = expectInstance(
      decodeEvaluator({ ValueEvaluator: 42 }, { ValueEvaluator }, new Map([['ValueEvaluator', 'value']])),
      ValueEvaluator
    )
    expect(value.value).toBe(42)

    expect(() => decodeEvaluator('Missing', new Map([['ValueEvaluator', ValueEvaluator as never]]), new Map())).toThrow(
      'Unknown evaluator name: "Missing" (registered: ValueEvaluator)'
    )

    // An evaluator name is read from a dataset file, so a plain-object registry must answer for
    // its own entries only. `constructor` otherwise resolves to `Object` and is constructed.
    const objectRegistry = { ValueEvaluator: ValueEvaluator as never }
    for (const inherited of ['constructor', 'toString', 'valueOf', '__proto__']) {
      expect(() => decodeEvaluator(inherited, objectRegistry, new Map())).toThrow(
        `Unknown evaluator name: ${JSON.stringify(inherited)} (registered: ValueEvaluator)`
      )
    }
  })

  it('decodeReportEvaluator constructs report evaluators and reports unknown names', () => {
    class TableReportEvaluator extends ReportEvaluator {
      static override evaluatorName = 'TableReportEvaluator'
      readonly title: string
      constructor(opts: { title: string }) {
        super()
        this.title = opts.title
      }
      evaluate() {
        return { columns: ['x'], rows: [[this.title]], title: this.title, type: 'table' as const }
      }
    }

    const decoded = expectInstance(
      decodeReportEvaluator({ TableReportEvaluator: { title: 'custom' } }, { TableReportEvaluator }, new Map()),
      TableReportEvaluator
    )
    expect(decoded.title).toBe('custom')
    expect(() => decodeReportEvaluator('MissingReport', {}, new Map())).toThrow('Unknown report evaluator name: "MissingReport"')
  })

  it('custom json schema providers narrow evaluator argument schemas', () => {
    class SchemaEvaluator extends Evaluator {
      static override evaluatorName = 'SchemaEvaluator'
      static jsonSchema() {
        return { additionalProperties: false, properties: { value: { type: 'string' } }, required: ['value'], type: 'object' }
      }
      evaluate(): boolean {
        return true
      }
    }

    class NullSchemaEvaluator extends Evaluator {
      static override evaluatorName = 'NullSchemaEvaluator'
      static jsonSchema() {
        return null
      }
      evaluate(): boolean {
        return true
      }
    }

    const schema = buildDatasetJsonSchema({
      customEvaluators: [SchemaEvaluator, NullSchemaEvaluator],
    })
    const text = JSON.stringify(schema)
    expect(text).toContain('"SchemaEvaluator"')
    expect(text).toContain('"value":{"type":"string"}')
    expect(text).toContain('"NullSchemaEvaluator"')
    expect(text).toContain('"properties":{"NullSchemaEvaluator":{}}')
  })

  it('accepts the short evaluator form that the serializer writes', () => {
    const dataset = new Dataset({ cases: [new Case({ evaluators: [new Equals({ value: 1 })], inputs: 'x' })], name: 'd' })
    expect(dataset.toObject()['cases']).toEqual([{ evaluators: [{ Equals: 1 }], inputs: 'x' }])

    // The first branch is the one that form validates against; the second is the kwargs form.
    expect(evaluatorBranches(dataset.jsonSchema(), 'Equals')).toEqual([
      { additionalProperties: false, properties: { Equals: {} }, required: ['Equals'], type: 'object' },
      {
        additionalProperties: false,
        properties: {
          Equals: {
            additionalProperties: false,
            properties: { evaluation_name: { type: 'string' }, value: {} },
            required: ['value'],
            type: 'object',
          },
        },
        required: ['Equals'],
        type: 'object',
      },
    ])
  })

  it('offers the bare name only for an evaluator that needs no arguments', () => {
    const schema = buildDatasetJsonSchema()
    // `new Equals()` throws, so a file naming it with no arguments must not validate.
    expect(evaluatorBranches(schema, 'Equals').map((branch) => branch['const'])).toEqual([undefined, undefined])
    expect(evaluatorBranches(schema, 'EqualsExpected')[0]).toEqual({ const: 'EqualsExpected', type: 'string' })
    // MaxDuration takes one required number, so the short form carries that number's schema.
    expect(evaluatorBranches(schema, 'MaxDuration')[0]).toEqual({
      additionalProperties: false,
      properties: { MaxDuration: { type: 'number' } },
      required: ['MaxDuration'],
      type: 'object',
    })
  })

  it('offers a short branch for a single-parameter evaluator the encoder writes short', () => {
    const encoded = encodeEvaluatorSpec(new EqualsExpected({ evaluation_name: 'x' }))
    expect(encoded).toEqual({ EqualsExpected: 'x' })

    const schema = buildDatasetJsonSchema()
    const shortBranch = evaluatorBranches(schema, 'EqualsExpected').find(
      (branch) => ((branch['properties'] ?? {}) as Record<string, unknown>)['EqualsExpected'] !== undefined
    )

    expect(shortBranch).toEqual({
      additionalProperties: false,
      properties: { EqualsExpected: { type: 'string' } },
      required: ['EqualsExpected'],
      type: 'object',
    })
  })

  it('round-trips the EqualsExpected evaluation name through the short form', () => {
    const encoded = encodeEvaluatorSpec(new EqualsExpected({ evaluation_name: 'x' }))
    expect(encoded).toEqual({ EqualsExpected: 'x' })

    const restored = Dataset.fromObject({ cases: [{ inputs: 1 }], evaluators: [encoded], name: 'rt' })
    const evaluator = restored.evaluators[0] as EqualsExpected
    expect(evaluator).toBeInstanceOf(EqualsExpected)
    expect(evaluator.evaluationName).toBe('x')
    expect(encodeEvaluatorSpec(evaluator)).toEqual({ EqualsExpected: 'x' })
  })

  it('honours primaryArgKeys for a custom evaluator, as decoding already does', () => {
    class TwoArgEvaluator extends Evaluator {
      static override evaluatorName = 'TwoArgEvaluator'
      static jsonSchema(): Record<string, unknown> {
        return {
          properties: { other: { type: 'number' }, subject: { type: 'string' } },
          required: ['subject'],
          type: 'object',
        }
      }
      evaluate(): boolean {
        return true
      }
    }

    const withoutKey = buildDatasetJsonSchema({ customEvaluators: [TwoArgEvaluator] })
    const withKey = buildDatasetJsonSchema({
      customEvaluators: [TwoArgEvaluator],
      primaryArgKeys: { TwoArgEvaluator: 'subject' },
    })

    const shortOf = (schema: Record<string, unknown>): unknown =>
      evaluatorBranches(schema, 'TwoArgEvaluator')
        .map((branch) => ((branch['properties'] ?? {}) as Record<string, unknown>)['TwoArgEvaluator'])
        .find((value) => JSON.stringify(value) === JSON.stringify({ type: 'string' }))

    expect(shortOf(withoutKey)).toBeUndefined()
    expect(shortOf(withKey)).toEqual({ type: 'string' })
  })

  it('lists an evaluator once when it is both registered and passed as custom', () => {
    class BothWaysEvaluator extends Evaluator {
      static override evaluatorName = 'BothWaysEvaluator'
      evaluate(): boolean {
        return true
      }
    }
    registerEvaluator(BothWaysEvaluator)

    const schema = buildDatasetJsonSchema({ customEvaluators: [BothWaysEvaluator] }) as {
      properties: { evaluators: { items: { anyOf: { const?: string }[] } } }
    }
    const branches = schema.properties.evaluators.items.anyOf.filter((branch) => branch.const === 'BothWaysEvaluator')

    expect(branches).toHaveLength(1)
  })
})

describe('Dataset YAML round-trip', () => {
  it('rejects merge keys that exceed the YAML expansion limit', () => {
    const aliases = ['seed: &a0 { k0: 0 }']
    for (let index = 1; index < 150; index += 1) {
      const current = String(index)
      const previous = String(index - 1)
      aliases.push(`a${current}: &a${current} { <<: *a${previous}, k${current}: ${current} }`)
    }
    aliases.push('name: excessive-merges', 'cases: []')

    let thrown: unknown
    try {
      Dataset.fromText(aliases.join('\n'), { format: 'yaml' })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toBe(
      [
        'merge keys exceeded maxTotalMergeKeys (10000) (141:24)',
        '',
        ' 138 | a137: &a137 { <<: *a136, k137: 137 }',
        ' 139 | a138: &a138 { <<: *a137, k138: 138 }',
        ' 140 | a139: &a139 { <<: *a138, k139: 139 }',
        ' 141 | a140: &a140 { <<: *a139, k140: 140 }',
        '------------------------------^',
        ' 142 | a141: &a141 { <<: *a140, k141: 141 }',
        ' 143 | a142: &a142 { <<: *a141, k142: 142 }',
      ].join('\n')
    )
  })

  it('serializes a small dataset to YAML in pydantic-evals shape', () => {
    const dataset = new Dataset<{ text: string }, string>({
      cases: [
        new Case<{ text: string }, string>({ expectedOutput: 'POSITIVE', inputs: { text: 'hello' }, name: 'a' }),
        new Case<{ text: string }, string>({
          evaluators: [new Contains({ value: 'POSITIVE' })],
          expectedOutput: 'POSITIVE',
          inputs: { text: 'world' },
          name: 'b',
        }),
      ],
      evaluators: [new EqualsExpected(), new MaxDuration({ seconds: 5 })],
      name: 'sentiment',
    })

    const yaml = dataset.toText('yaml')
    const parsed = parseYaml(yaml) as Record<string, unknown>
    expect(parsed['name']).toBe('sentiment')
    expect((parsed['evaluators'] as unknown[])[0]).toBe('EqualsExpected')
    expect((parsed['evaluators'] as unknown[])[1]).toEqual({ MaxDuration: 5 })
    const cases = parsed['cases'] as Record<string, unknown>[]
    expect(cases[0]?.['name']).toBe('a')
    expect(cases[0]?.['expected_output']).toBe('POSITIVE')
    expect(cases[1]?.['evaluators']).toEqual([{ Contains: 'POSITIVE' }])
  })

  it('round-trips dataset → YAML → dataset preserving evaluators', () => {
    const original = new Dataset({
      cases: [
        new Case({
          evaluators: [new Equals({ value: 42 }), new IsInstance({ typeName: 'string' })],
          inputs: 'foo',
          name: 'a',
        }),
      ],
      evaluators: [new EqualsExpected(), new MaxDuration({ seconds: 10 })],
      name: 'roundtrip',
    })
    const yaml = original.toText('yaml')
    const restored = Dataset.fromText(yaml, { format: 'yaml' })

    expect(restored.name).toBe('roundtrip')
    expect(restored.evaluators).toHaveLength(2)
    expect(restored.evaluators[0]).toBeInstanceOf(EqualsExpected)
    expect(restored.evaluators[1]).toBeInstanceOf(MaxDuration)
    expect((restored.evaluators[1] as MaxDuration).seconds).toBe(10)

    expect(restored.cases).toHaveLength(1)
    const caseEvals = restored.cases[0]!.evaluators
    expect(caseEvals).toHaveLength(2)
    expect(caseEvals[0]).toBeInstanceOf(Equals)
    expect((caseEvals[0] as Equals).value).toBe(42)
    expect(caseEvals[1]).toBeInstanceOf(IsInstance)
    expect((caseEvals[1] as IsInstance).typeName).toBe('string')
  })

  it('round-trips dataset → JSON → dataset', () => {
    const original = new Dataset({
      cases: [new Case({ expectedOutput: 1, inputs: { x: 1 }, name: 'a' })],
      evaluators: [new EqualsExpected()],
      name: 'json-test',
    })
    const json = original.toText('json')
    const restored = Dataset.fromText(json, { format: 'json' })
    expect(restored.name).toBe('json-test')
    expect(restored.cases[0]?.expectedOutput).toBe(1)
  })

  it('toObject includes schema, report evaluators, case metadata and per-case evaluators', () => {
    const dataset = new Dataset({
      cases: [
        new Case({
          evaluators: [new Contains({ value: 'ok' })],
          expectedOutput: 'ok',
          inputs: 'input',
          metadata: { split: 'test' },
          name: 'case-a',
        }),
      ],
      evaluators: [new EqualsExpected()],
      name: 'object-test',
      reportEvaluators: [new ConfusionMatrixEvaluator({ expected: { from: 'expected_output' }, predicted: { from: 'output' } })],
    })

    expect(dataset.toObject({ schemaPath: './schema.json' })).toEqual({
      $schema: './schema.json',
      cases: [
        {
          evaluators: [{ Contains: 'ok' }],
          expected_output: 'ok',
          inputs: 'input',
          metadata: { split: 'test' },
          name: 'case-a',
        },
      ],
      evaluators: ['EqualsExpected'],
      name: 'object-test',
      report_evaluators: ['ConfusionMatrixEvaluator'],
    })
  })

  it('uses defaultName and custom evaluator registries when restoring objects', () => {
    class CustomEvaluator extends Evaluator {
      static override evaluatorName = 'CustomEvaluator'
      readonly value: string
      constructor(opts: { value: string }) {
        super()
        this.value = opts.value
      }
      evaluate(): boolean {
        return true
      }
    }

    const restored = Dataset.fromObject(
      {
        cases: [{ evaluators: [{ CustomEvaluator: 'case' }], inputs: 1 }],
        evaluators: [{ CustomEvaluator: 'dataset' }],
      },
      {
        customEvaluators: [CustomEvaluator as never],
        defaultName: 'default-name',
        primaryArgKeys: { CustomEvaluator: 'value' },
      }
    )

    expect(restored.name).toBe('default-name')
    expect(restored.evaluators[0]).toBeInstanceOf(CustomEvaluator)
    expect((restored.evaluators[0] as CustomEvaluator).value).toBe('dataset')
    expect(restored.cases[0]?.evaluators[0]).toBeInstanceOf(CustomEvaluator)
    expect((restored.cases[0]?.evaluators[0] as CustomEvaluator).value).toBe('case')
  })

  it('falls back to globally registered custom evaluators when no custom registry is provided', () => {
    class GloballyRegisteredEvaluator extends Evaluator {
      static override evaluatorName = 'GloballyRegisteredEvaluator'
      readonly value: string
      constructor(opts: { value: string }) {
        super()
        this.value = opts.value
      }
      evaluate(): boolean {
        return true
      }
    }

    registerEvaluator(GloballyRegisteredEvaluator)
    const restored = Dataset.fromObject(
      {
        cases: [{ inputs: 1 }],
        evaluators: [{ GloballyRegisteredEvaluator: 'global' }],
        name: 'global-registry',
      },
      { primaryArgKeys: { GloballyRegisteredEvaluator: 'value' } }
    )

    expect(restored.evaluators[0]).toBeInstanceOf(GloballyRegisteredEvaluator)
    expect((restored.evaluators[0] as GloballyRegisteredEvaluator).value).toBe('global')
  })

  it('Dataset.jsonSchema() includes registered built-in evaluators', () => {
    const schema = new Dataset({ cases: [], name: 'x' }).jsonSchema()
    const text = JSON.stringify(schema)
    expect(text).toContain('Equals')
    expect(text).toContain('EqualsExpected')
    expect(text).toContain('Contains')
    expect(text).toContain('IsInstance')
    expect(text).toContain('LLMJudge')
    expect(text).toContain('case_sensitive')
    expect(text).toContain('predicted_from')
    expect(text).toContain('score_key')
    expect(schema['title']).toBe('PydanticEvalsDataset')
  })

  it('Dataset.jsonSchema() forwards primaryArgKeys, so fromObject and the schema agree', () => {
    class ForwardedKeyEvaluator extends Evaluator {
      static override evaluatorName = 'ForwardedKeyEvaluator'
      static jsonSchema(): Record<string, unknown> {
        return {
          properties: { other: { type: 'number' }, subject: { type: 'string' } },
          required: ['subject'],
          type: 'object',
        }
      }
      evaluate(): boolean {
        return true
      }
    }

    const dataset = new Dataset({ cases: [], name: 'x' })
    const schema = dataset.jsonSchema({
      customEvaluators: [ForwardedKeyEvaluator],
      primaryArgKeys: { ForwardedKeyEvaluator: 'subject' },
    })

    const shortBranch = evaluatorBranches(schema, 'ForwardedKeyEvaluator')
      .map((branch) => ((branch['properties'] ?? {}) as Record<string, unknown>)['ForwardedKeyEvaluator'])
      .find((value) => JSON.stringify(value) === JSON.stringify({ type: 'string' }))
    expect(shortBranch).toEqual({ type: 'string' })
  })

  it('reads and writes Python-compatible flat ConfusionMatrixEvaluator options', () => {
    const restored = Dataset.fromObject({
      cases: [{ inputs: 'x' }],
      name: 'flat-report-evaluator',
      report_evaluators: [
        {
          ConfusionMatrixEvaluator: {
            expected_from: 'metadata',
            predicted_from: 'labels',
            predicted_key: 'predicted',
          },
        },
      ],
    })

    expect(restored.reportEvaluators[0]).toBeInstanceOf(ConfusionMatrixEvaluator)
    expect(restored.reportEvaluators[0]?.toJSON()).toEqual({
      expected_from: 'metadata',
      predicted_from: 'labels',
      predicted_key: 'predicted',
    })
  })

  it('toFile + fromFile work on Node and round-trip via the filesystem', async () => {
    const ds = new Dataset({
      cases: [new Case({ inputs: { v: 1 }, name: 'tmp' })],
      evaluators: [new EqualsExpected()],
      name: 'file-test',
    })
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), 'logfire-evals-'))
    const filePath = path.join(tmpdir, 'dataset.yaml')
    try {
      await ds.toFile(filePath)
      const restored = await Dataset.fromFile(filePath)
      expect(restored.name).toBe('file-test')
      expect(restored.cases[0]?.inputs).toEqual({ v: 1 })
    } finally {
      await fs.rm(tmpdir, { force: true, recursive: true })
    }
  })

  it('toFile writes schema sidecar idempotently when schemaPath is provided', async () => {
    const ds = new Dataset({
      cases: [new Case({ inputs: { v: 1 }, name: 'tmp' })],
      evaluators: [new EqualsExpected()],
      name: 'file-test',
    })
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), 'logfire-evals-schema-'))
    const filePath = path.join(tmpdir, 'dataset.yaml')
    const schemaPath = path.join(tmpdir, 'dataset.schema.json')
    try {
      await ds.toFile(filePath, { schemaPath: 'dataset.schema.json' })
      expect(await fs.readFile(filePath, 'utf8')).toContain('# yaml-language-server: $schema=dataset.schema.json')
      const firstSchema = await fs.readFile(schemaPath, 'utf8')
      const parsedSchema = JSON.parse(firstSchema) as { title?: unknown }
      expect(parsedSchema.title).toBe('PydanticEvalsDataset')
      const firstMtime = (await fs.stat(schemaPath)).mtimeMs

      await sleep(20)
      await ds.toFile(filePath, { schemaPath: 'dataset.schema.json' })

      expect(await fs.readFile(schemaPath, 'utf8')).toBe(firstSchema)
      expect((await fs.stat(schemaPath)).mtimeMs).toBe(firstMtime)
    } finally {
      await fs.rm(tmpdir, { force: true, recursive: true })
    }
  })

  it('records an absolute schemaPath relative to the dataset file', async () => {
    const ds = new Dataset({ cases: [new Case({ inputs: { v: 1 }, name: 'tmp' })], name: 'file-test' })
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), 'logfire-evals-abs-schema-'))
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'logfire-evals-elsewhere-'))
    try {
      // Absolute and next to the dataset: the file records the bare name, so the dataset is
      // still readable after it is committed and opened somewhere else.
      const insidePath = path.join(tmpdir, 'dataset.schema.json')
      const yamlPath = path.join(tmpdir, 'dataset.yaml')
      await ds.toFile(yamlPath, { schemaPath: insidePath })
      expect((await fs.readFile(yamlPath, 'utf8')).split('\n')[0]).toBe('# yaml-language-server: $schema=dataset.schema.json')
      const insideSchema = JSON.parse(await fs.readFile(insidePath, 'utf8')) as { title: string }
      expect(insideSchema.title).toBe('PydanticEvalsDataset')

      const jsonPath = path.join(tmpdir, 'dataset.json')
      await ds.toFile(jsonPath, { schemaPath: insidePath })
      const written = JSON.parse(await fs.readFile(jsonPath, 'utf8')) as { $schema: string }
      expect(written.$schema).toBe('dataset.schema.json')

      // Absolute and somewhere else: there is no relative form to prefer, so it is kept.
      const outsidePath = path.join(outsideDir, 'shared.schema.json')
      await ds.toFile(yamlPath, { schemaPath: outsidePath })
      expect((await fs.readFile(yamlPath, 'utf8')).split('\n')[0]).toBe(`# yaml-language-server: $schema=${outsidePath}`)
      const outsideSchema = JSON.parse(await fs.readFile(outsidePath, 'utf8')) as { title: string }
      expect(outsideSchema.title).toBe('PydanticEvalsDataset')
    } finally {
      await fs.rm(tmpdir, { force: true, recursive: true })
      await fs.rm(outsideDir, { force: true, recursive: true })
    }
  })

  it('records an absolute schemaPath relative to a dataset given by a relative path', async () => {
    const ds = new Dataset({ cases: [new Case({ inputs: { v: 1 }, name: 'tmp' })], name: 'rel-file-test' })
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    // realpath, because `process.cwd()` reports the resolved path after chdir and the tmpdir on
    // macOS is reached through a symlink.
    const tmpdir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'logfire-evals-rel-dataset-')))
    const previousCwd = process.cwd()
    process.chdir(tmpdir)
    try {
      await fs.mkdir('data')
      // A relative dataset path with an absolute schema path is what a `path.join(cwd, ...)`
      // helper produces; containment has to be judged with both sides anchored the same way.
      await ds.toFile(path.join('data', 'dataset.yaml'), { schemaPath: path.join(tmpdir, 'data', 'dataset.schema.json') })
      expect((await fs.readFile(path.join('data', 'dataset.yaml'), 'utf8')).split('\n')[0]).toBe(
        '# yaml-language-server: $schema=dataset.schema.json'
      )
    } finally {
      process.chdir(previousCwd)
      await fs.rm(tmpdir, { force: true, recursive: true })
    }
  })

  it('records a mixed-separator schema path relative to the dataset file', async () => {
    // Deno stub, like the drive-letter test below: the paths stay strings so this runs anywhere.
    const originalDeno = (globalThis as { Deno?: unknown }).Deno
    const files = new Map<string, string>()
    ;(globalThis as { Deno?: unknown }).Deno = {
      readTextFile: async (path: string) => {
        const text = files.get(path)
        return text === undefined ? Promise.reject(new Error(`missing ${path}`)) : Promise.resolve(text)
      },
      writeTextFile: async (path: string, text: string) => {
        files.set(path, text)
        return Promise.resolve()
      },
    }

    try {
      const ds = new Dataset({ cases: [new Case({ inputs: { v: 1 }, name: 'tmp' })], name: 'mixed-sep-test' })
      // Forward slashes in the dataset path, backslashes in the schema path: the same directory
      // spelled two ways, which a string-prefix comparison would miss.
      await ds.toFile('C:/data/dataset.yaml', { schemaPath: 'C:\\data\\dataset.schema.json' })

      expect(files.get('C:/data/dataset.yaml')?.split('\n')[0]).toBe('# yaml-language-server: $schema=dataset.schema.json')
    } finally {
      ;(globalThis as { Deno?: unknown }).Deno = originalDeno
    }
  })

  it('records a Windows drive-letter schema path relative to the dataset file', async () => {
    // Driven through the Deno stub so the paths stay strings and the test runs anywhere. A drive
    // letter looks like a URI scheme, which is what kept it out of the relative-reference path.
    const originalDeno = (globalThis as { Deno?: unknown }).Deno
    const files = new Map<string, string>()
    ;(globalThis as { Deno?: unknown }).Deno = {
      readTextFile: async (path: string) => {
        const text = files.get(path)
        return text === undefined ? Promise.reject(new Error(`missing ${path}`)) : Promise.resolve(text)
      },
      writeTextFile: async (path: string, text: string) => {
        files.set(path, text)
        return Promise.resolve()
      },
    }

    try {
      const ds = new Dataset({ cases: [new Case({ inputs: { v: 1 }, name: 'tmp' })], name: 'win-file-test' })
      await ds.toFile('C:\\data\\dataset.yaml', { schemaPath: 'C:\\data\\dataset.schema.json' })

      expect(files.get('C:\\data\\dataset.yaml')?.split('\n')[0]).toBe('# yaml-language-server: $schema=dataset.schema.json')
      expect(files.has('C:\\data\\dataset.schema.json')).toBe(true)

      // A real URI is still recorded as given.
      await ds.toFile('C:\\data\\dataset.yaml', { schemaPath: 'https://example.com/dataset.schema.json' })
      expect(files.get('C:\\data\\dataset.yaml')?.split('\n')[0]).toBe(
        '# yaml-language-server: $schema=https://example.com/dataset.schema.json'
      )
    } finally {
      ;(globalThis as { Deno?: unknown }).Deno = originalDeno
    }
  })

  it('prefers Deno readTextFile/writeTextFile helpers when present', async () => {
    const originalDeno = (globalThis as { Deno?: unknown }).Deno
    const files = new Map<string, string>()
    const calls: string[] = []
    ;(globalThis as { Deno?: unknown }).Deno = {
      readTextFile: async (path: string) => {
        calls.push(`read:${path}`)
        const text = files.get(path)
        return text === undefined ? Promise.reject(new Error(`missing ${path}`)) : Promise.resolve(text)
      },
      writeTextFile: async (path: string, text: string) => {
        calls.push(`write:${path}`)
        files.set(path, text)
        return Promise.resolve()
      },
    }

    try {
      const ds = new Dataset({
        cases: [new Case({ inputs: { v: 1 }, name: 'tmp' })],
        name: 'deno-file-test',
      })
      await ds.toFile('/tmp/deno-dataset.yaml', { schemaPath: 'deno.schema.json' })
      expect(calls).toEqual(['write:/tmp/deno-dataset.yaml', 'read:/tmp/deno.schema.json', 'write:/tmp/deno.schema.json'])
      expect(files.get('/tmp/deno-dataset.yaml')).toContain('# yaml-language-server: $schema=deno.schema.json')
      const restored = await Dataset.fromFile('/tmp/deno-dataset.yaml')
      expect(restored.name).toBe('deno-file-test')
      expect(restored.cases[0]?.inputs).toEqual({ v: 1 })
    } finally {
      ;(globalThis as { Deno?: unknown }).Deno = originalDeno
    }
  })

  it('rejects malformed dataset objects with a helpful zod error', () => {
    expect(() => Dataset.fromObject({ cases: 'not-an-array', name: 'x' })).toThrow(/expected array/iu)
  })
})

describe('YAML helpers', () => {
  it('parseYaml reads a Python-style dataset', () => {
    const yaml = `
name: example
cases:
  - name: c1
    inputs: { text: hello }
    expected_output: GOOD
    evaluators:
      - Contains: GOOD
evaluators:
  - EqualsExpected
`
    const parsed = parseYaml(yaml) as Record<string, unknown>
    expect(parsed['name']).toBe('example')
    const cases = parsed['cases'] as Record<string, unknown>[]
    expect(cases[0]?.['evaluators']).toEqual([{ Contains: 'GOOD' }])
    expect(parsed['evaluators']).toEqual(['EqualsExpected'])
  })

  it('stringifyYaml emits round-trippable text', () => {
    const obj = { evaluators: ['EqualsExpected', { Contains: 'foo' }], name: 'x' }
    const text = stringifyYaml(obj)
    expect(parseYaml(text)).toEqual(obj)
  })
})

describe('syntax errors in dataset text', () => {
  const messageOf = (text: string, format: 'json' | 'yaml'): string => {
    try {
      Dataset.fromText(text, { format })
    } catch (error) {
      return (error as Error).message
    }
    return ''
  }
  const yaml = (key: string): string =>
    ['name: d', 'cases:', '  - inputs:', `      ${key}: sk-1234`, `      prompt: ${'x'.repeat(31)}: y`].join('\n')

  it('does not quote text that scrubbing would redact as a whole', () => {
    expect(messageOf(yaml('api_key'), 'yaml')).toBe('bad indentation of a mapping entry (5:46)')
    expect(messageOf('{"api_key": sk-1234}', 'json')).toBe('Dataset text is not valid JSON')
    expect(messageOf('{"api_key": "sk-1234" "x"}', 'json')).toMatch(/^Dataset text is not valid JSON(?: \(position \d+\))?$/u)
    expect(messageOf('password: *hunter2abc', 'yaml')).toBe('unidentified alias ... (1:22)')
    expect(messageOf('password: !hunter2abc', 'yaml')).toMatch(/^unknown tag \.\.\. \(\d+:\d+\)$/u)
  })

  it('keeps errors that have no position', () => {
    expect(messageOf('name: d\npassword: x\n---\nname: e', 'yaml')).toBe('expected a single document in the stream, but found more')
  })

  it('quotes other text', () => {
    expect(messageOf(yaml('plan_no'), 'yaml')).toContain('sk-1234')
    expect(messageOf('{"plan": sk-1234}', 'json')).toContain('sk-1234')
  })
})
