// Web entry of the component gallery (react-native-web).
import { AppRegistry } from "react-native";
import { Gallery } from "./Gallery";

AppRegistry.registerComponent("gallery", () => Gallery);
AppRegistry.runApplication("gallery", { rootTag: document.getElementById("root") });
