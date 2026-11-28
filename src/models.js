'use strict';

const mongoose = require('mongoose');

const clientSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    tokenHash: { type: String, required: true, unique: true },
    createdAt: { type: Number, required: true },
    revoked: { type: Boolean, default: false }
  },
  {
    collection: 'clients',
    versionKey: false,
    toJSON: {
      transform(_doc, ret) {
        delete ret._id;
        delete ret.__v;
        delete ret.tokenHash;
        return ret;
      }
    },
    toObject: {
      transform(_doc, ret) {
        delete ret._id;
        delete ret.__v;
        delete ret.tokenHash;
        return ret;
      }
    }
  }
);

const jobSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true },
    clientId: { type: String, required: true, index: true },
    url: { type: String, required: true },
    intervalMinutes: { type: Number, required: true, enum: [1, 2] },
    enabled: { type: Boolean, default: true, index: true },
    createdAt: { type: Number, required: true },
    lastRunAt: { type: Number, default: null },
    nextRunAt: { type: Number, default: null },
    lastStatus: { type: Number, default: null },
    lastOk: { type: Boolean, default: null },
    lastError: { type: String, default: null }
  },
  {
    collection: 'jobs',
    versionKey: false,
    toJSON: {
      transform(_doc, ret) {
        delete ret._id;
        delete ret.__v;
        return ret;
      }
    },
    toObject: {
      transform(_doc, ret) {
        delete ret._id;
        delete ret.__v;
        return ret;
      }
    }
  }
);

jobSchema.index({ enabled: 1, nextRunAt: 1 });
jobSchema.index({ clientId: 1, url: 1 }, { unique: true });

const Client = mongoose.models.Client || mongoose.model('Client', clientSchema);
const Job = mongoose.models.Job || mongoose.model('Job', jobSchema);

function serializeClient(doc) {
  return {
    id: doc.id,
    name: doc.name,
    createdAt: doc.createdAt,
    revoked: Boolean(doc.revoked)
  };
}

function serializeJob(doc) {
  return {
    id: doc.id,
    clientId: doc.clientId,
    url: doc.url,
    intervalMinutes: doc.intervalMinutes,
    enabled: Boolean(doc.enabled),
    createdAt: doc.createdAt,
    lastRunAt: doc.lastRunAt ?? null,
    nextRunAt: doc.nextRunAt ?? null,
    lastStatus: doc.lastStatus ?? null,
    lastOk: doc.lastOk ?? null,
    lastError: doc.lastError ?? null
  };
}

module.exports = {
  Client,
  Job,
  clientSchema,
  jobSchema,
  serializeClient,
  serializeJob
};
