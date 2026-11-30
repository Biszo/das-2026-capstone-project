'use strict';

class MemoryStore {
    constructor() {
        this.events = new Map();
        this.nextEventNumber = 1;
    }

    async createEventRecord(data) {
        const id = `evt_${this.nextEventNumber}`;
        this.nextEventNumber += 1;
        const record = { id, ...data };
        this.events.set(id, record);
        return record;
    }

    async getEventRecord(id) {
        return this.events.get(id) || null;
    }

    async listEventRecords() {
        return [...this.events.values()];
    }
}

module.exports = { MemoryStore };