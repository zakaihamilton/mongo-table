"use server";

import { MongoClient, ObjectId } from "mongodb";

function validateMongoUri(uri) {
  if (typeof uri !== "string") {
    throw new Error("MongoDB URI must be a non-empty string");
  }

  const trimmed = uri.trim();
  if (!trimmed) {
    throw new Error("MongoDB URI must be a non-empty string");
  }

  if (!trimmed.startsWith("mongodb://") && !trimmed.startsWith("mongodb+srv://")) {
    throw new Error('MongoDB URI must start with "mongodb://" or "mongodb+srv://"');
  }

  const schemeEnd = trimmed.indexOf("://");
  const scheme = trimmed.slice(0, schemeEnd);
  const afterScheme = trimmed.slice(schemeEnd + 3);
  const pathMatch = afterScheme.search(/[/?#]/);
  const authority = pathMatch === -1 ? afterScheme : afterScheme.slice(0, pathMatch);
  const rest = pathMatch === -1 ? "" : afterScheme.slice(pathMatch);

  const atIndex = authority.lastIndexOf("@");
  const userInfo = atIndex === -1 ? "" : authority.slice(0, atIndex + 1);
  const hostPart = atIndex === -1 ? authority : authority.slice(atIndex + 1);

  if (!hostPart) {
    throw new Error("Invalid MongoDB URI: missing host");
  }

  if (scheme === "mongodb+srv" && hostPart.includes(",")) {
    throw new Error("Invalid MongoDB URI: mongodb+srv cannot have multiple hosts");
  }

  if (scheme === "mongodb" && hostPart.includes(",")) {
    const hosts = hostPart.split(",");
    for (const host of hosts) {
      if (!host) {
        throw new Error("Invalid MongoDB URI");
      }
      try {
        const parsed = new URL(`${scheme}://${userInfo}${host}${rest}`);
        if (parsed.protocol !== "mongodb:" || !parsed.hostname) {
          throw new Error("Invalid MongoDB URI");
        }
      } catch {
        throw new Error("Invalid MongoDB URI");
      }
    }
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "mongodb:" && parsed.protocol !== "mongodb+srv:") ||
      !parsed.hostname
    ) {
      throw new Error("Invalid MongoDB URI");
    }
  } catch {
    throw new Error("Invalid MongoDB URI");
  }

  return trimmed;
}

function createMongoClient(uri, options) {
  const validUri = validateMongoUri(uri);
  return new MongoClient(validUri, options);
}

// Helper to serialize documents (convert ObjectId to string, etc)
function serializeDocument(doc) {
  return JSON.parse(
    JSON.stringify(doc, (_key, value) => {
      return value;
    }),
  );
}

// Better serializer that specifically targets MongoDB types if possible,
// but JSON.parse(JSON.stringify()) is the robust 'dumb' way to strip methods.
function cleanDocs(docs) {
  return docs.map((doc) => {
    // Convert _id to string manually to be nice
    const newDoc = { ...doc };
    if (newDoc._id) {
      newDoc._id = newDoc._id.toString();
    }
    return JSON.parse(JSON.stringify(newDoc));
  });
}

export async function testConnection(uri) {
  let client;
  try {
    client = createMongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    await client.db().admin().listDatabases();
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    if (client) await client.close();
  }
}

export async function listDatabases(uri) {
  let client;
  try {
    client = createMongoClient(uri);
    await client.connect();
    const result = await client.db().admin().listDatabases();
    return { databases: result.databases };
  } catch (error) {
    throw new Error(error.message);
  } finally {
    if (client) await client.close();
  }
}

export async function listCollections(uri, dbName) {
  let client;
  try {
    client = createMongoClient(uri);
    await client.connect();
    const db = client.db(dbName);
    const collections = await db.listCollections().toArray();
    return { collections: collections.map((c) => ({ name: c.name })) };
  } catch (error) {
    throw new Error(error.message);
  } finally {
    if (client) await client.close();
  }
}

export async function getDocuments(
  uri,
  dbName,
  colName,
  page = 1,
  limit = 20,
  sortField,
  sortDir = "asc",
  searchQuery,
  filter = {},
) {
  let client;
  try {
    client = createMongoClient(uri);
    await client.connect();
    const db = client.db(dbName);
    const collection = db.collection(colName);

    // Ensure index exists for folder if filter is used (optional but good practice)

    const skip = (page - 1) * limit;

    // Build query
    let query = { ...filter };

    if (searchQuery) {
      const sample = await collection.findOne({});
      if (sample) {
        const escapedQuery = searchQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const orClauses = [];
        for (const key in sample) {
          if (typeof sample[key] === "string") {
            orClauses.push({ [key]: { $regex: escapedQuery, $options: "i" } });
          }
        }
        if (orClauses.length > 0) {
          if (Object.keys(query).length > 0) {
            query = { $and: [{ ...query }, { $or: orClauses }] };
          } else {
            query = { $or: orClauses };
          }
        }
      }
    }

    // Sort
    const sortOptions = {};
    if (sortField) {
      sortOptions[sortField] = sortDir === "asc" ? 1 : -1;
    } else {
      sortOptions._id = -1; // Default new first
    }

    const totalCount = await collection.countDocuments(query);
    const docs = await collection.find(query).sort(sortOptions).skip(skip).limit(limit).toArray();

    return {
      documents: cleanDocs(docs),
      totalCount,
      page,
      limit,
    };
  } catch (error) {
    throw new Error(error.message);
  } finally {
    if (client) await client.close();
  }
}

export async function getAllDocuments(uri, dbName, colName) {
  let client;
  try {
    client = createMongoClient(uri);
    await client.connect();
    const db = client.db(dbName);
    const collection = db.collection(colName);

    const docs = await collection.find({}).toArray();
    return cleanDocs(docs);
  } catch (error) {
    throw new Error(error.message);
  } finally {
    if (client) await client.close();
  }
}

export async function getDocument(uri, dbName, colName, id) {
  let client;
  try {
    client = createMongoClient(uri);
    await client.connect();
    const db = client.db(dbName);
    const collection = db.collection(colName);

    let query = { _id: id };
    try {
      query = { _id: new ObjectId(id) };
    } catch (_e) {
      // If ID is not a valid ObjectId, try as string
      query = { _id: id };
    }

    // If first query fails (e.g. valid ObjectId format but stored as string), try fallback
    let doc = await collection.findOne(query);
    if (!doc) {
      doc = await collection.findOne({ _id: id });
    }

    return doc ? serializeDocument(doc) : null;
  } catch (error) {
    throw new Error(error.message);
  } finally {
    if (client) await client.close();
  }
}

export async function getDistinctValues(uri, dbName, colName, field) {
  let client;
  try {
    client = createMongoClient(uri);
    await client.connect();
    const db = client.db(dbName);
    const collection = db.collection(colName);

    const values = await collection.distinct(field);
    // Filter to only string values for folder structure
    return values.filter((v) => typeof v === "string").sort();
  } catch (error) {
    throw new Error(error.message);
  } finally {
    if (client) await client.close();
  }
}
