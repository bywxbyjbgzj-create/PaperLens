import test from 'node:test'
import assert from 'node:assert/strict'
import {compareVersions} from '../src/components/marketplace/version.ts'
test('major version precedes patch comparison',()=>assert.equal(compareVersions('2.0.0','1.9.10'),1))
