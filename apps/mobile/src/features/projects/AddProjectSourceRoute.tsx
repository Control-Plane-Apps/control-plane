import { StackActions, useNavigation } from "@react-navigation/native";
import { useEffect } from "react";
import { AddProjectSourceScreen } from "./AddProjectScreen";

export function AddProjectSourceRoute() {
  return <AddProjectSourceScreen />;
}

/** Old iPhone add-workspace links now open the Project form without registering a folder. */
export function PhoneAddProjectRedirect() {
  const navigation = useNavigation();
  useEffect(() => {
    navigation.getParent()?.dispatch(
      StackActions.replace("ProjectSheet", {
        screen: "NewProject",
        params: { mode: "new" },
      }),
    );
  }, [navigation]);
  return null;
}
