import mongoose, { connect } from "mongoose"
import {DB_NAME} from "../constants.js"

const connectDB=async()=>{
    try {
        // DB_URL now carries the 3 replica-set members + "?replicaSet=rs0", so we can't
        // string-append the db name anymore (it would land after the query string).
        // Instead we pass it as the dbName option. writeConcern defaults to w:"majority"
        // (Layer 4, Decision 3) so important writes survive a primary failover; the
        // view-flusher overrides this to w:1 per-write for speed.
        const connection_instance=await mongoose.connect(process.env.DB_URL, {
            dbName: DB_NAME,
            writeConcern: { w: "majority" },
        });
        console.log(`yayy! mongodb connected DB_HOST: ${connection_instance.connection.host}`);
        
    } catch (error) {
        console.log("MONGO_DB connection FAILED ",error);
        process.exit(1);
    }
}

/* const connectDB = () => {
  mongoose.connect(`${process.env.DB_URL}/${DB_NAME}`)
    .then((connection_instance) => {
      console.log(`yayy! mongodb connected DB_HOST: ${connection_instance.connection.host}`);
    })
    .catch((error) => {
      console.log("MONGO_DB connection FAILED ", error);
      process.exit(1);
    });
};
 */

export default connectDB